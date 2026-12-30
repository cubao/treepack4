#include "core.hpp"
#include <algorithm>
#include <limits>

namespace tp {
namespace {
// A Python callback may call back into the same instance or release the GIL.
// Borrowed nodes must survive until the enclosing operation has finished.
struct Borrow {
    unsigned& active;
    explicit Borrow(unsigned& count) : active(count) {
        ++active;
    }
    ~Borrow() {
        --active;
    }
    Borrow(const Borrow&) = delete;
    Borrow& operator=(const Borrow&) = delete;
};

Path edit_path(const std::string& path) {
    auto parts = split(path);
    if (parts.empty())
        throw std::invalid_argument("cannot replace the root");
    for (const auto& p : parts)
        check_name(p);
    return parts;
}
template <typename T>
auto& select(T& dir, View key) {
    auto it = dir.children.upper_bound(key);
    require(it != dir.children.begin(), "missing initial page bound");
    return std::prev(it)->second;
}

template <typename T>
void order_blocks(std::vector<T*>& blocks) {
    // Empty files share their start with the next payload. Put them first
    // so they never break a contiguous read, regardless of path order.
    auto order = [](const Node* a, const Node* b) {
        return a->start == b->start ? a->end < b->end : a->start < b->start;
    };
    if (!std::is_sorted(blocks.begin(), blocks.end(), order))
        std::sort(blocks.begin(), blocks.end(), order);
}
} // namespace

const char* label(Kind kind) {
    constexpr const char* tags[] = {"dir",   "dir",     "dir_index_ref", "file_blob",
                                    "value", "symlink", "treepack_ref",  "external_ref"};
    return tags[static_cast<unsigned>(kind)];
}

void check_name(View name) {
    require(!name.empty() && name != "." && name != ".." && name.find('/') == View::npos &&
                name.find('\0') == View::npos,
            "invalid path component");
}

std::string hex(View binary) {
    constexpr char digits[] = "0123456789abcdef";
    std::string result(binary.size() * 2, '0');
    std::size_t pos = 0;
    for (unsigned char byte : binary) {
        result[pos++] = digits[byte >> 4];
        result[pos++] = digits[byte & 15];
    }
    return result;
}

std::string unhex(View text) {
    require(text.size() == 64, "invalid digest length");
    auto digit = [](char ch) {
        if (ch >= '0' && ch <= '9')
            return ch - '0';
        require(ch >= 'a' && ch <= 'f', "invalid digest");
        return ch - 'a' + 10;
    };
    std::string out(32, '\0');
    for (size_t i = 0; i < 32; ++i)
        out[i] = static_cast<char>(digit(text[2 * i]) * 16 + digit(text[2 * i + 1]));
    return out;
}

void Node::set_sha(View bytes) {
    require(bytes.empty() || bytes.size() == digest.size(), "invalid digest length");
    has_digest = !bytes.empty();
    if (has_digest)
        std::copy(bytes.begin(), bytes.end(), digest.begin());
}

void Node::validate_attributes() const {
    require(extra.is_object(), "invalid attributes");
    for (auto field : {"type", "range", "stored_sha256", "compressed", "original_size"})
        require(!extra.contains(field), "reserved file attribute");
}

void Node::validate(unsigned version, Size limit, bool encrypted) const {
    if (kind != Kind::File && kind != Kind::Page)
        return;
    require(start <= end && end <= limit, "out-of-bounds block");
    require(kind == Kind::File || start != end, "empty directory page");
    if (version != 4)
        return;
    require(start >= header_size, "range inside header");
    require(has_digest || (kind == Kind::File && !encrypted), "invalid stored digest");
    if (encrypted)
        require(end - start >= 28, "truncated sealed block");
    if (kind == Kind::File) {
        require(has_size, "missing original size");
        require(compressed || original == end - start - (encrypted ? 28 : 0),
                "wrong raw file length");
        require(!compressed || end - start > (encrypted ? 28u : 0u), "empty compressed file");
    }
}

Node Node::from_object(Json item, unsigned version) {
    require(item.is_object(), "invalid entry");
    auto text = [&](const char* key) -> const std::string& {
        auto it = item.find(key);
        require(it != item.end() && it->is_string(), "missing string field");
        return it->get_ref<const std::string&>();
    };
    Node n;
    const auto& tag = text("type");
    if (tag == "file_blob" || tag == "dir_index_ref") {
        n.kind = tag == "file_blob" ? Kind::File : Kind::Page;
        auto [s, e] = range(item);
        n.start = s;
        n.end = e;
        if (version == 4 && item.contains("stored_sha256"))
            n.set_sha(unhex(text("stored_sha256")));
        if (n.kind == Kind::File) {
            if (item.contains("compressed")) {
                require(item["compressed"].is_boolean(), "invalid compression flag");
                n.compressed = item["compressed"].get<bool>();
            } else {
                require(version != 4, "missing compression flag");
                n.compressed = true;
            }
            if (version == 1)
                n.compressed = true;
            if (item.contains("original_size")) {
                n.original = number(item["original_size"]);
                n.has_size = true;
            }
            item.erase("compressed");
            item.erase("original_size");
        }
        item.erase("range");
        item.erase("stored_sha256");
    } else if (tag == "value") {
        n.kind = Kind::Value;
        text("value");
    } else if (tag == "symlink") {
        n.kind = Kind::Link;
        text("target");
    } else if (tag == "treepack_ref" || tag == "external_ref") {
        n.kind = tag == "treepack_ref" ? Kind::Mount : Kind::External;
        text("ref");
        text("backend");
        if (n.kind == Kind::External) {
            require(item.contains("original_size"), "missing external size");
            number(item["original_size"]);
        }
    } else
        throw FormatError("unknown entry type");
    item.erase("type");
    if (!item.empty())
        n.extra = std::move(item);
    return n;
}

Index::Index(bool encrypted) : encrypted_(encrypted) {
    record_.meta = Json::object();
}

Index::Index(View raw, unsigned version, Size limit, bool encrypted)
    : record_(decode_root(raw, version, limit, encrypted)), version_(version),
      encrypted_(encrypted) {}

void Index::check_idle() const {
    if (active_)
        throw std::runtime_error("index is in use by an active operation");
}

const Node* Index::cached(const Node& node) const {
    auto it = cache_.find({node.start, node.end});
    if (it == cache_.end())
        return nullptr;
    require(it->second.first == node.sha(), "conflicting page digests");
    return &it->second.second;
}

const Node& Index::supply(Size start, Size end, View digest, View raw) const {
    auto child = decode_page(raw, version_, version_ == 4 ? start : record_.blob_length, encrypted_,
                             record_.pages_start);
    auto it =
        cache_.try_emplace(std::make_pair(start, end), std::string(digest), std::move(child)).first;
    require(it->second.first == digest, "conflicting page digests");
    return it->second.second;
}

const Node& Index::resolve(const Node& node) const {
    if (node.kind != Kind::Page)
        return node;
    if (auto* page = cached(node))
        return *page;
    require(bool(loader_), "missing index source");
    Borrow borrow(active_);
    auto raw = loader_(node.start, node.end, node.sha());
    return supply(node.start, node.end, node.sha(), raw);
}

std::size_t Index::pending(const Node& input, bool recursive, const RequestPage& request) const {
    Borrow borrow(active_);
    Blocks pages;
    Size budget = max_items;
    // A shallow listing follows shards of this directory only. Stop at the
    // first missing page on each branch, then repeat after it is supplied.
    auto collect = [&](auto& self, const Node& ref, unsigned depth) -> void {
        require(depth <= max_depth * 2 && budget-- > 0, "directory traversal limit exceeded");
        auto* node = ref.kind == Kind::Page ? cached(ref) : &ref;
        if (!node) {
            pages.push_back(&ref);
            return;
        }
        if (node->kind == Kind::Pages || recursive)
            for (const auto& [_, child] : node->children)
                if (child.directory())
                    self(self, child, depth + 1);
    };
    collect(collect, input, 0);
    order_blocks(pages);
    auto same_page = [](const Node* a, const Node* b) {
        if (a->start != b->start || a->end != b->end)
            return false;
        require(a->sha() == b->sha(), "conflicting page digests");
        return true;
    };
    pages.erase(std::unique(pages.begin(), pages.end(), same_page), pages.end());
    // Old pages may border deleted data, a previous root or a footer. Only
    // combine adjacent referenced extents, never read across a gap.
    constexpr Size window = 1 << 20;
    for (size_t i = 0; i < pages.size();) {
        auto first = pages[i]->start, stop = pages[i]->end;
        auto j = i + 1;
        while (j < pages.size() && pages[j]->start == stop && pages[j]->end - first <= window)
            stop = pages[j++]->end;
        for (; i < j; ++i)
            request(*pages[i], first, stop);
    }
    return pages.size();
}

// A lookup walks string views of the original path. No temporary vector of
// components or Python dictionary is needed for a file read.
const Node* Index::find(View path, View* remainder) const {
    if (remainder)
        *remainder = "";
    const Node* node = &record_.tree;
    unsigned depth = 0, pages = 0;
    while (!path.empty()) {
        auto rest = path;
        auto pos = path.find('/');
        auto part = path.substr(0, pos);
        path.remove_prefix(pos == View::npos ? path.size() : pos + 1);
        if (part.empty())
            continue;
        if (remainder && node && node->kind == Kind::Mount) {
            *remainder = rest;
            return node;
        }
        require(++depth <= max_depth, "path too deep");
        if (!node)
            continue;
        node = &resolve(*node);
        while (node->kind == Kind::Pages) {
            require(++pages <= max_depth, "too many pages");
            node = &resolve(select(*node, part));
        }
        if (node->kind != Kind::Dir) {
            node = nullptr;
            continue;
        }
        auto it = node->children.find(part);
        node = it == node->children.end() ? nullptr : &it->second;
    }
    return node;
}

void Index::traverse(const Node& input, std::string& path, bool recursive, unsigned depth,
                     unsigned pages, View lo, View hi, Size& count, const Visit& emit) const {
    require(pages <= max_depth, "page nesting limit exceeded");
    const auto& dir = resolve(input);
    const auto& children = dir.children;
    if (dir.kind == Kind::Pages) {
        for (auto it = children.begin(); it != children.end(); ++it) {
            auto next = std::next(it);
            View lower = it->first.empty() ? lo : View(it->first);
            View upper = next == children.end() ? hi : View(next->first);
            require(lower >= lo && (hi.empty() || upper <= hi) && (upper.empty() || lower < upper),
                    "bad nested page bounds");
            traverse(it->second, path, recursive, depth, pages + 1, lower, upper, count, emit);
        }
        return;
    }
    const auto prefix = path.size();
    for (const auto& [name, node] : children) {
        require(depth < max_depth, "directory nesting limit exceeded");
        require(name >= lo && (hi.empty() || name < hi), "name outside page bounds");
        require(++count <= max_items, "too many directory entries");
        path.append(name);
        emit({path, name, node, depth});
        if (recursive && node.directory()) {
            path.push_back('/');
            traverse(node, path, true, depth + 1, pages, "", "", count, emit);
        }
        path.resize(prefix);
    }
}

void Index::visit(View path, bool recursive, const Visit& emit) const {
    Borrow borrow(active_);
    auto* node = find(path);
    if (!node)
        return;
    std::string prefix;
    Size count = 0;
    traverse(*node, prefix, recursive, 0, 0, "", "", count, emit);
}

void Index::visit_blocks(const VisitBlocks& emit) const {
    Borrow borrow(active_);
    Blocks blocks;
    visit("", true, [&](const Entry& e) {
        if (e.node.kind == Kind::File)
            blocks.push_back(&e.node);
    });
    order_blocks(blocks);
    emit(blocks);
}

void Index::set_meta(Json meta) {
    check_idle();
    if (!meta.is_object())
        throw std::invalid_argument("meta must be a mapping");
    record_.meta = std::move(meta);
}

Node::Children& Index::bucket(Node& dir, const std::string& key) {
    Node* node = &dir;
    for (unsigned d = 0; d <= max_depth; ++d) {
        if (node->kind == Kind::Page)
            *node = resolve(*node);
        if (node->kind == Kind::Dir)
            return node->children;
        if (node->kind != Kind::Pages)
            throw std::invalid_argument("path crosses a non-directory");
        node = &select(*node, key);
    }
    throw FormatError("page depth limit exceeded");
}
Node& Index::mutable_directory(const Path& path, std::size_t count, bool create) {
    Node* current = &record_.tree;
    for (size_t i = 0; i < count; ++i) {
        auto& entries = bucket(*current, path[i]);
        auto it = create ? entries.try_emplace(path[i]).first : entries.find(path[i]);
        if (it == entries.end())
            throw std::out_of_range("missing directory");
        current = &it->second;
        if (!current->directory())
            throw std::invalid_argument("not a directory");
    }
    return *current;
}
void Index::mkdir(const std::string& path) {
    check_idle();
    auto parts = edit_path(path);
    mutable_directory(parts, parts.size(), true);
}
void Index::put(const std::string& path, Node entry) {
    check_idle();
    auto parts = edit_path(path);
    if (entry.directory())
        throw std::invalid_argument("use mkdir for directories");
    entry.validate(4, std::numeric_limits<Size>::max(), encrypted_);
    auto& parent = mutable_directory(parts, parts.size() - 1, true);
    auto& entries = bucket(parent, parts.back());
    auto [it, inserted] = entries.try_emplace(parts.back(), std::move(entry));
    if (!inserted) {
        if (it->second.directory())
            throw std::invalid_argument("remove directory before replacing it");
        it->second = std::move(entry);
    }
}
void Index::erase(const std::string& path, bool recursive) {
    check_idle();
    auto parts = edit_path(path);
    auto* entry = find(path);
    if (!entry)
        throw std::out_of_range("missing path");
    if (entry->directory() && !recursive)
        visit(path, false, [](const Entry&) {
            throw std::invalid_argument("nonempty directory requires recursive=True");
        });
    auto& parent = mutable_directory(parts, parts.size() - 1, false);
    bucket(parent, parts.back()).erase(parts.back());
}
void Index::move(const std::string& source, const std::string& dest) {
    check_idle();
    auto from = edit_path(source), to = edit_path(dest);
    auto* node = find(source);
    if (!node)
        throw std::out_of_range("missing source");
    if (from == to)
        return;
    if (find(dest))
        throw std::invalid_argument("destination already exists");
    if (to.size() > from.size() && std::equal(from.begin(), from.end(), to.begin()))
        throw std::invalid_argument("destination inside source");
    if (to.size() > from.size() && node->directory())
        visit(source, true, [&](const Entry& e) {
            require(to.size() + 1 + e.depth <= max_depth, "move exceeds directory nesting limit");
        });
    auto& parent = mutable_directory(to, to.size() - 1, true);
    auto& target = bucket(parent, to.back());
    auto& origin = bucket(mutable_directory(from, from.size() - 1, false), from.back());
    auto handle = origin.extract(from.back());
    handle.key() = to.back();
    target.insert(std::move(handle));
}

// Flatten page boundaries in one traversal. Destination map entries have
// stable addresses, so the physical copy order need not match path order.
void Index::repack(Index& dest, const Copy& transfer, const MissingSize& missing,
                   Size chunk) const {
    require(this != &dest && dest.version_ == 4 && dest.record_.tree.children.empty() &&
                dest.encrypted_ == encrypted_ && !(version_ == 3 && encrypted_) && chunk,
            "invalid copy destination");
    dest.check_idle();
    Borrow borrow(dest.active_);
    std::vector<Node*> parents{&dest.record_.tree};
    std::vector<Node*> blocks;
    visit("", true, [&](const Entry& e) {
        if (version_ != 4)
            check_name(e.name);
        parents.resize(e.depth + 1);
        auto& children = parents.back()->children;
        auto& n = children.emplace_hint(children.end(), e.name, Node{})->second;
        if (e.node.directory()) {
            parents.push_back(&n);
            return;
        }
        n = e.node;
        if (n.kind != Kind::File)
            return;
        if (!n.has_size) {
            n.original = n.compressed ? missing(e.path) : n.end - n.start;
            n.has_size = true;
        }
        blocks.push_back(&n);
    });
    order_blocks(blocks);
    std::vector<Node*> batch;
    Size pos = header_size;
    for (size_t i = 0; i < blocks.size();) {
        batch.clear();
        auto first = i;
        Size begin = blocks[i]->start, end = begin;
        while (i < blocks.size() && batch.size() < 8192) {
            auto* n = blocks[i];
            if (!batch.empty() && (n->start != end || n->end - begin > chunk))
                break;
            batch.push_back(n);
            end = n->end;
            ++i;
            while (i < blocks.size() && blocks[i]->start == n->start && blocks[i]->end == end) {
                require(blocks[i]->sha() == n->sha(), "conflicting file digests");
                ++i;
            }
        }
        transfer(begin, end, batch);
        size_t j = first;
        for (auto* n : batch) {
            Size length = n->end - n->start;
            require(length <= std::numeric_limits<Size>::max() - pos, "archive size overflow");
            auto start = n->start;
            auto stop = n->end;
            do {
                auto* item = blocks[j++];
                item->start = pos;
                item->end = pos + length;
                if (item != n)
                    item->set_sha(n->sha());
                item->validate(4, item->end, encrypted_);
            } while (j < i && blocks[j]->start == start && blocks[j]->end == stop);
            pos += length;
        }
    }
}
Bytes Index::encode(const StorePage& store, Size target, Size pages_start) {
    if (version_ != 4 || target < 512 || target > (16u << 20))
        throw std::invalid_argument("invalid v4 page budget");
    Borrow borrow(active_);
    return encode_root(record_.meta, record_.tree, store, target, pages_start);
}
} // namespace tp
