#include "core.hpp"
#include <algorithm>
#include <limits>

namespace tp {
namespace {
Size name_size(View key) {
    auto n = key.size();
    return n + (n <= 31 ? 1 : n <= 255 ? 2 : n <= 65535 ? 3 : 5);
}

struct Buffer {
    Bytes out;
    void byte(Size v) {
        out.push_back(static_cast<std::uint8_t>(v));
    }
    void big(Size v, unsigned width) {
        while (width)
            byte(v >> (8 * --width));
    }
    void integer(Size n) {
        if (n <= 127)
            byte(n);
        else if (n <= 255) {
            byte(0xcc);
            byte(n);
        } else if (n <= 65535) {
            byte(0xcd);
            big(n, 2);
        } else if (n <= 0xffffffffULL) {
            byte(0xce);
            big(n, 4);
        } else {
            byte(0xcf);
            big(n, 8);
        }
    }
    void map(Size n) {
        require(n <= max_items, "too many entries");
        if (n <= 15)
            byte(0x80 + n);
        else if (n <= 65535) {
            byte(0xde);
            big(n, 2);
        } else {
            byte(0xdf);
            big(n, 4);
        }
    }
    void str(View value) {
        auto n = value.size();
        require(n <= 0xffffffffULL, "name too long");
        if (n <= 31)
            byte(0xa0 + n);
        else if (n <= 255) {
            byte(0xd9);
            byte(n);
        } else if (n <= 65535) {
            byte(0xda);
            big(n, 2);
        } else {
            byte(0xdb);
            big(n, 4);
        }
        out.insert(out.end(), value.begin(), value.end());
    }
    void append(const Bytes& value) {
        out.insert(out.end(), value.begin(), value.end());
    }
    void tag(Kind k, unsigned fields) {
        byte(0x90 + fields);
        byte(static_cast<unsigned>(k));
    }
    void leaf(const Node& n) {
        bool file = n.kind == Kind::File;
        if (file || n.kind == Kind::Page) {
            tag(n.kind, file ? (n.extra.empty() ? 5 : 6) : 4);
            integer(n.start);
            integer(n.end - n.start);
            if (file) {
                if (n.compressed)
                    integer(n.original);
                else
                    byte(0xc0);
            }
            if (!n.has_digest)
                byte(0xc0);
            else {
                byte(0xc4);
                byte(32);
                out.insert(out.end(), n.digest.begin(), n.digest.end());
            }
            if (file && !n.extra.empty())
                append(pack(n.extra));
        } else {
            tag(n.kind, 2);
            append(pack(n.extra));
        }
    }
};

struct Item {
    View name;
    size_t offset;
    size_t length;
    Size size() const {
        return name_size(name) + length;
    }
};

// A level holds serialized children in one buffer, including all file
// descriptors. Sizing, spilling and splitting do not re-encode them.
struct Level {
    static constexpr Size overhead = 7; // array, tag and the largest map header
    Kind kind;
    Buffer buffer;
    std::vector<Item> items;
    Size size = overhead;

    explicit Level(Kind type) : kind(type) {}
    void add(View name, size_t start) {
        items.push_back({name, start, buffer.out.size() - start});
        size += items.back().size();
    }
    Bytes slice(size_t first, size_t end) const {
        Buffer page;
        Size needed = overhead;
        for (auto i = first; i < end; ++i)
            needed += items[i].size();
        page.out.reserve(needed);
        page.tag(kind, 2);
        page.map(end - first);
        for (auto i = first; i < end; ++i) {
            auto& item = items[i];
            page.str(kind == Kind::Pages && i == first ? View("") : item.name);
            auto p = buffer.out.begin() + item.offset;
            page.out.insert(page.out.end(), p, p + item.length);
        }
        return std::move(page.out);
    }
};

class Encoder {
    const StorePage& store;
    Size target;

    void reference(Buffer& out, const Bytes& page) const {
        auto ref = store(page);
        require(ref.kind == Kind::Page, "invalid page reference");
        ref.validate(4, std::numeric_limits<Size>::max(), false);
        out.leaf(ref);
    }
    bool overfull(const Level& level) const {
        // Leave room for two children on each side of a split, even for
        // names larger than the page budget.
        return level.size > target && level.items.size() >= 4;
    }
    void split(const Level& level, Level& parent, View lower, Size fill) const {
        for (size_t i = 0; i < level.items.size();) {
            auto j = i;
            Size size = Level::overhead;
            while (j < level.items.size()) {
                auto extra = level.items[j].size();
                if ((size + extra > target || size >= fill) && j - i >= 2)
                    break;
                size += extra;
                ++j;
            }
            auto start = parent.buffer.out.size();
            reference(parent.buffer, level.slice(i, j));
            parent.add(i ? level.items[i].name : lower, start);
            i = j;
        }
    }
    Bytes finish(Level level) const {
        while (overfull(level)) {
            Level parent(Kind::Pages);
            split(level, parent, "", target);
            level = std::move(parent);
        }
        return level.slice(0, level.items.size());
    }

    struct Subtree {
        Level level;
        bool routed;
        Size weight;
    };

    Subtree directory(const Node& dir) const {
        Level level(dir.kind);
        level.items.reserve(dir.children.size());
        level.buffer.out.reserve(dir.children.size() * 48);
        struct Candidate {
            size_t index;
            bool routed;
            Size weight;
        };
        Size weight = 0;
        std::vector<Candidate> subdirs;
        bool routed = dir.kind == Kind::Pages;
        for (auto& [name, node] : dir.children) {
            auto offset = level.buffer.out.size();
            if (node.kind == Kind::Dir || node.kind == Kind::Pages) {
                auto child = directory(node);
                routed |= child.routed;
                weight += child.weight;
                if (dir.kind == Kind::Pages) {
                    // A modified shard belongs to this same directory. Promote
                    // its split directly into the current routing table, with
                    // the original lower bound on the first replacement.
                    if (overfull(child.level)) {
                        // Balance a growing shard by encoded bytes. Packing
                        // the first page full on every split makes descending
                        // inserts repeatedly split the same path.
                        auto payload = child.level.size - Level::overhead;
                        auto groups = 1 + (payload - 1) / (target - Level::overhead);
                        split(child.level, level, name, Level::overhead + payload / groups);
                        continue;
                    }
                    reference(level.buffer, child.level.slice(0, child.level.items.size()));
                } else {
                    auto bytes = finish(std::move(child.level));
                    if (bytes.size() >= std::max<Size>(64, target / 16))
                        subdirs.push_back({level.items.size(), child.routed, child.weight});
                    level.buffer.append(bytes);
                }
            } else {
                ++weight;
                routed |= node.kind == Kind::Page;
                level.buffer.leaf(node);
            }
            level.add(name, offset);
        }
        // Prefer keeping the routes to sub-pages close to the root. Splitting
        // off a leaf adds one hop only for files in that leaf.
        const auto budget = routed || level.size > target ? target / 2 : target;
        if (level.size > budget && !subdirs.empty()) {
            std::sort(subdirs.begin(), subdirs.end(), [&](auto a, auto b) {
                if (a.routed != b.routed)
                    return !a.routed;
                auto left = level.items[a.index].length, right = level.items[b.index].length;
                // Rank internal nodes by bytes per descendant. Keep dense
                // routing information inline, even when it is relatively large.
                if (a.routed) {
                    auto x = left * b.weight, y = right * a.weight;
                    if (x != y)
                        return x > y;
                }
                return left == right ? a.index < b.index : left > right;
            });
            for (auto candidate : subdirs) {
                if (level.size <= budget)
                    break;
                auto& item = level.items[candidate.index];
                if (candidate.routed && item.length < budget / 2)
                    break;
                auto first = level.buffer.out.begin() + item.offset;
                Bytes page(first, first + item.length);
                level.size -= item.length;
                item.offset = level.buffer.out.size();
                reference(level.buffer, page);
                item.length = level.buffer.out.size() - item.offset;
                level.size += item.length;
                routed = true;
            }
        }
        routed |= overfull(level);
        return {std::move(level), routed, std::max<Size>(weight, 1)};
    }

  public:
    Encoder(const StorePage& callback, Size budget) : store(callback), target(budget) {}
    Bytes encode(const Node& root) const {
        return finish(directory(root).level);
    }
};
} // namespace

Bytes encode_root(const Json& meta, Node& root, const StorePage& store, Size target,
                  Size pages_start) {
    Buffer result;
    result.map(3);
    result.str("pages_start");
    result.integer(pages_start);
    result.str("meta");
    result.append(pack(meta));
    result.str("tree");
    result.append(Encoder(store, target).encode(root));
    return std::move(result.out);
}
} // namespace tp
