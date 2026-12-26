#include "core.hpp"
#include <algorithm>
#include <limits>
#include <set>

namespace tp {
namespace {
// Read structural fields directly into the tree. User metadata and attributes
// keep the full MessagePack type system and use the bounded SAX reader.
class Decoder {
    View data;
    unsigned version;
    Size limit;
    bool encrypted;
    Size entries = 0, furthest = 0;

    View take(Size n) {
        require(n <= data.size(), "truncated MessagePack");
        View bytes = data.substr(0, n);
        data.remove_prefix(n);
        return bytes;
    }
    unsigned peek() const {
        require(!data.empty(), "truncated MessagePack");
        return static_cast<unsigned char>(data.front());
    }
    unsigned byte() {
        auto b = peek();
        data.remove_prefix(1);
        return b;
    }
    Size big(unsigned width) {
        Size result = 0;
        for (unsigned char b : take(width))
            result = (result << 8) | b;
        return result;
    }
    Size integer() {
        auto b = byte();
        if (b < 128)
            return b;
        if (b >= 0xcc && b <= 0xcf)
            return big(1u << (b - 0xcc));
        require(b >= 0xd0 && b <= 0xd3 && peek() < 128, "expected nonnegative integer");
        return big(1u << (b - 0xd0));
    }
    bool boolean() {
        auto b = byte();
        require(b == 0xc2 || b == 0xc3, "invalid boolean");
        return b == 0xc3;
    }
    static bool is_string(unsigned b) {
        return (b & 0xe0) == 0xa0 || (b >= 0xd9 && b <= 0xdb);
    }
    static bool is_map(unsigned b) {
        return (b & 0xf0) == 0x80 || b == 0xde || b == 0xdf;
    }
    View str() {
        auto b = byte();
        require(is_string(b), "expected string");
        return take(b < 0xc0 ? b & 31 : big(1u << (b - 0xd9)));
    }
    std::string key() {
        View s = str();
        std::string result(s);
        if (std::any_of(s.begin(), s.end(), [](unsigned char c) { return c >= 128; })) {
            try {
                (void)Json(result).dump();
            } catch (const Json::exception&) {
                throw FormatError("invalid UTF-8");
            }
        }
        return result;
    }
    View digest() {
        auto b = byte();
        if (b == 0xc0)
            return {};
        require(b >= 0xc4 && b <= 0xc6 && big(1u << (b - 0xc4)) == 32, "expected binary digest");
        return take(32);
    }
    Size count(bool map) {
        auto b = byte();
        unsigned prefix = map ? 0x80 : 0x90, extended = map ? 0xde : 0xdc;
        require((b & 0xf0) == prefix || b == extended || b == extended + 1,
                "expected map or array");
        Size n = b < 0xc0 ? b & 15 : big(b == extended ? 2 : 4);
        require(n <= max_items && n <= data.size() / (map ? 2 : 1), "invalid container length");
        return n;
    }

    void skip(unsigned depth = 0) {
        require(depth <= max_depth + 8, "metadata nesting limit exceeded");
        auto b = peek();
        if (is_string(b)) {
            str();
            return;
        }
        if (is_map(b) || (b & 0xf0) == 0x90 || b == 0xdc || b == 0xdd) {
            bool map = is_map(b);
            auto n = count(map);
            for (Size i = 0; i < n; ++i) {
                if (map)
                    str();
                skip(depth + 1);
            }
            return;
        }
        byte();
        if (b < 128 || b >= 0xe0 || b == 0xc0 || b == 0xc2 || b == 0xc3)
            return;
        if (b >= 0xcc && b <= 0xd3)
            take(1u << ((b - 0xcc) % 4));
        else if (b >= 0xc4 && b <= 0xc6)
            take(big(1u << (b - 0xc4)));
        else if (b == 0xca || b == 0xcb)
            take(b == 0xca ? 4 : 8);
        else
            throw FormatError("unsupported MessagePack value");
    }
    Json generic() {
        auto start = data;
        skip();
        return unpack(start.substr(0, start.size() - data.size()));
    }

    void validate(const Node& n) {
        n.validate(version, limit, encrypted);
        if (version != 4 || n.kind == Kind::File)
            furthest = std::max(furthest, n.end);
    }
    static void insert(Node& parent, std::string name, Node child) {
        auto& items = parent.children;
        if (items.empty() || items.rbegin()->first < name)
            items.emplace_hint(items.end(), std::move(name), std::move(child));
        else
            require(items.try_emplace(std::move(name), std::move(child)).second, "duplicate name");
    }
    Node current(unsigned depth, bool page_only = false) {
        require(depth <= max_depth && ++entries <= max_items, "tree limit exceeded");
        const auto n = count(false);
        require(n >= 2, "invalid node length");
        auto tag = integer();
        require(tag <= static_cast<unsigned>(Kind::External), "unknown node tag");
        Node node;
        node.kind = static_cast<Kind>(tag);
        require(!page_only || node.kind == Kind::Page, "expected page reference");
        if (node.kind == Kind::Dir || node.kind == Kind::Pages) {
            bool pages = node.kind == Kind::Pages;
            require(n == 2, "invalid directory");
            auto size = count(true);
            for (Size i = 0; i < size; ++i) {
                auto name = key();
                if (!pages || !name.empty())
                    check_name(name);
                Node child = current(depth + (pages ? 0 : 1), pages);
                insert(node, std::move(name), std::move(child));
            }
            require(!pages || node.children.count(""), "missing initial page bound");
        } else if (node.kind == Kind::File || node.kind == Kind::Page) {
            const bool file = node.kind == Kind::File;
            require(file ? (n == 5 || n == 6) : n == 4, "wrong block entry length");
            node.start = integer();
            Size length = integer();
            require(node.start <= limit && length <= limit - node.start, "out-of-bounds block");
            node.end = node.start + length;
            if (file) {
                node.has_size = true;
                node.compressed = peek() != 0xc0;
                if (node.compressed)
                    node.original = integer();
                else {
                    byte();
                    require(!encrypted || length >= 28, "truncated sealed block");
                    node.original = length - (encrypted ? 28 : 0);
                }
            }
            node.set_sha(digest());
            if (n == 6) {
                node.extra = generic();
                node.validate_attributes();
            }
            validate(node);
        } else {
            require(n == 2, "invalid special entry");
            Json extra = generic();
            require(extra.is_object() && !extra.contains("type"), "invalid node attributes");
            extra["type"] = label(node.kind);
            node = Node::from_object(std::move(extra), 4);
        }
        return node;
    }

    // v1–3 have maps for both descriptors and directories. Most file maps
    // contain only these fields. Leave arbitrary attributes to generic().
    bool plain_file(Size n, Node& node) {
        if (n < 2 || n > 4)
            return false;
        unsigned seen = 0;
        for (Size i = 0; i < n; ++i) {
            auto field = str();
            unsigned f = 0;
            if (field == "type" && is_string(peek()) && str() == "file_blob")
                f = 1;
            else if (field == "range" && !is_map(peek()) && !is_string(peek())) {
                if (count(false) != 2)
                    return false;
                node.start = integer();
                node.end = integer();
                f = 2;
            } else if (field == "original_size" && !is_map(peek()) && !is_string(peek())) {
                node.original = integer();
                node.has_size = true;
                f = 4;
            } else if (field == "compressed" && (peek() == 0xc2 || peek() == 0xc3)) {
                node.compressed = boolean();
                f = 8;
            } else
                return false;
            require(!(seen & f), "duplicate file field");
            seen |= f;
        }
        if ((seen & 3) != 3)
            return false;
        if (version == 1 || !(seen & 8))
            node.compressed = true;
        node.kind = Kind::File;
        return true;
    }
    Node legacy(unsigned depth) {
        require(depth <= max_depth && ++entries <= max_items, "tree limit exceeded");
        if (is_string(peek())) {
            Node node;
            node.kind = Kind::Value;
            node.extra = {{"value", key()}};
            return node;
        }
        View start = data;
        auto size = count(true);
        auto fields = data;
        Node file;
        if (plain_file(size, file)) {
            validate(file);
            return file;
        }
        data = fields;
        // A descriptor can put the type field last. Recognize it even if
        // its preceding attributes contain arbitrary nested objects.
        auto before = furthest;
        Node dir;
        try {
            for (Size i = 0; i < size; ++i) {
                auto name = key();
                if ((name == "type" && is_string(peek())) ||
                    (!is_map(peek()) && !is_string(peek())))
                    break;
                insert(dir, std::move(name), legacy(depth + 1));
            }
            if (dir.children.size() == size)
                return dir;
        } catch (const FormatError&) {
            // The candidate directory might instead be a descriptor.
        }
        data = start;
        furthest = before;
        Node node = Node::from_object(generic(), version);
        validate(node);
        return node;
    }
    Node tree() {
        auto node = version == 4 ? current(0) : legacy(0);
        require(node.kind == Kind::Dir || node.kind == Kind::Pages, "expected directory");
        return node;
    }

  public:
    Decoder(View raw, unsigned v, Size max_offset, bool sealed)
        : data(raw), version(v), limit(max_offset), encrypted(sealed) {
        require(v >= 1 && v <= 4, "unsupported version");
    }
    Node page(Size pages_start) {
        auto result = tree();
        require(version != 4 || furthest <= pages_start, "file overlaps directory pages");
        require(data.empty(), "trailing page data");
        return result;
    }
    Record root() {
        Record result;
        if (version != 4)
            limit = std::numeric_limits<Size>::max();
        auto fields = count(true);
        std::set<std::string> seen;
        for (Size i = 0; i < fields; ++i) {
            auto name = key();
            require(seen.insert(name).second, "duplicate root key");
            if (name == "meta")
                result.meta = generic();
            else if (name == (version == 4 ? "tree" : "index"))
                result.tree = tree();
            else if (version == 4 && name == "pages_start")
                result.pages_start = integer();
            else if (version != 4 && name == "blob_length")
                result.blob_length = integer();
            else
                generic();
        }
        require(data.empty() && result.meta.is_object() &&
                    seen.count(version == 4 ? "tree" : "index"),
                "invalid root");
        require(version != 4 || (result.pages_start >= header_size && result.pages_start <= limit),
                "invalid page extent");
        require(version != 4 || furthest <= result.pages_start, "file overlaps directory pages");
        require(version == 4 || (seen.count("blob_length") && furthest <= result.blob_length),
                "invalid legacy blob length");
        return result;
    }
};
} // namespace

Record decode_root(View raw, unsigned version, Size limit, bool encrypted) {
    return Decoder(raw, version, limit, encrypted).root();
}
Node decode_page(View raw, unsigned version, Size limit, bool encrypted, Size pages_start) {
    return Decoder(raw, version, limit, encrypted).page(pages_start);
}
} // namespace tp
