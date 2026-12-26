#include "core.hpp"
#include <algorithm>
#include <limits>
#include <tuple>

namespace tp {
namespace {
constexpr auto unbounded = std::numeric_limits<Size>::max();

Json directory() {
    return {{"type", "dir"}, {"index", Json::object()}};
}
const std::string& kind(const Json& entry) {
    require(entry.is_object() && entry.contains("type") && entry.at("type").is_string(),
            "missing node type");
    return entry.at("type").get_ref<const std::string&>();
}
bool is_dir(const Json& node) {
    const auto& tag = kind(node);
    return tag == "dir" || tag == "pages" || tag == "dir_index_ref";
}
void check_name(const std::string& name) {
    require(!name.empty() && name != "." && name != ".." && name.find('/') == std::string::npos &&
                name.find('\0') == std::string::npos,
            "invalid path component");
}
Path edit_path(const std::string& path) {
    auto parts = split(path);
    if (parts.empty())
        throw std::invalid_argument("cannot replace the root");
    for (const auto& p : parts)
        check_name(p);
    return parts;
}
const std::string& digest(const Json& node) {
    const auto& d = node.at("stored_sha256").get_ref<const std::string&>();
    require(d.size() == 64 && d.find_first_not_of("0123456789abcdef") == std::string::npos,
            "invalid stored SHA-256");
    return d;
}
template <typename T>
auto& select(T& pages, const std::string& key) {
    using Map = std::conditional_t<std::is_const_v<T>, const Json::object_t, Json::object_t>;
    auto& fields = pages.template get_ref<Map&>();
    auto iter = fields.upper_bound(key);
    require(iter != fields.begin(), "missing initial page bound");
    return std::prev(iter)->second;
}
} // namespace

Index::Index(bool encrypted) : meta_(Json::object()), root_(directory()), encrypted_(encrypted) {}

Index::Index(View raw, unsigned version, Size limit, bool encrypted)
    : version_(version), encrypted_(encrypted) {
    auto record = unpack(raw);
    require(record.is_object() && record.contains("meta") && record["meta"].is_object(),
            "invalid root metadata");
    meta_ = std::move(record["meta"]);
    if (version == 4) {
        require(record.contains("tree"), "missing tree");
        root_ = std::move(record["tree"]);
        require(kind(root_) == "dir" || kind(root_) == "pages", "invalid root directory");
    } else {
        require(version >= 1 && version <= 3 && record.contains("index") &&
                    record.contains("blob_length"),
                "invalid legacy root");
        blob_length_ = number(record["blob_length"]);
        root_ = std::move(record["index"]);
        limit = blob_length_;
    }
    normalize(root_, limit, 0);
    require(is_dir(root_), "not a directory root");
}

void Index::validate_leaf(const Json& node, Size limit) const {
    const auto& tag = kind(node);
    const auto text = [&](const char* key) {
        require(node.contains(key) && node.at(key).is_string(), "missing string field");
    };
    if (tag == "file_blob" || tag == "dir_index_ref") {
        const auto [s, e] = range(node);
        require((version_ != 4 || s >= header_size) && e <= limit, "out-of-bounds block");
        const bool file = tag == "file_blob";
        require(file || e != s, "empty directory page");
        if (version_ == 4) {
            if (!file || encrypted_ || node.contains("stored_sha256")) {
                text("stored_sha256");
                digest(node);
            }
            if (encrypted_)
                require(e - s >= 28, "truncated sealed block");
            if (file)
                require(node.contains("compressed") && node.contains("original_size"),
                        "missing file information");
        }
        if (file) {
            require(!node.contains("compressed") || node.at("compressed").is_boolean(),
                    "invalid compression flag");
            if (node.contains("original_size")) {
                const auto length = number(node.at("original_size"));
                if (version_ == 4 && !node.at("compressed").get<bool>())
                    require(length == e - s - (encrypted_ ? 28 : 0), "wrong raw file length");
            }
        }
    } else if (tag == "symlink")
        text("target");
    else if (tag == "value")
        text("value");
    else if (tag == "treepack_ref" || tag == "external_ref") {
        text("ref");
        text("backend");
        if (tag == "external_ref") {
            require(node.contains("original_size"), "missing external size");
            number(node.at("original_size"));
        }
    } else
        throw FormatError("unknown node type");
}

void Index::normalize(Json& node, Size limit, unsigned depth) const {
    require(depth <= max_depth, "directory nesting limit exceeded");
    if (version_ != 4) {
        if (node.is_string()) {
            auto value = std::move(node);
            node = {{"type", "value"}, {"value", std::move(value)}};
            return;
        }
        require(node.is_object(), "invalid legacy directory");
        if (!node.contains("type") || !node.at("type").is_string()) {
            auto entries = std::move(node);
            node = directory();
            node["index"] = std::move(entries);
        } else if (kind(node) == "file_blob") {
            if (version_ == 1 || !node.contains("compressed"))
                node["compressed"] = true;
        }
    }
    const auto& tag = kind(node);
    if (tag != "dir" && tag != "pages") {
        validate_leaf(node, limit);
        return;
    }
    require(node.contains("index") && node["index"].is_object(), "invalid directory index");
    auto& children = node["index"];
    const bool branches = tag == "pages";
    require(!branches || (version_ == 4 && children.contains("")), "invalid page bounds");
    for (auto& [key, entry] : children.items()) {
        if (version_ == 4 && (!branches || !key.empty()))
            check_name(key);
        if (branches)
            require(kind(entry) == "dir_index_ref", "expected page reference");
        normalize(entry, limit, branches ? depth : depth + 1);
    }
}

const Json& Index::resolve(const Json& dir) const {
    if (kind(dir) != "dir_index_ref")
        return dir;
    auto bounds = range(dir);
    std::string sha = version_ == 4 ? digest(dir) : "";
    auto found = cache_.find(bounds);
    if (found == cache_.end()) {
        require(bool(loader_), "missing index source");
        const auto [s, e] = bounds;
        auto loaded = unpack(loader_(s, e, sha));
        normalize(loaded, version_ == 4 ? s : blob_length_, 0);
        require(kind(loaded) == "dir" || kind(loaded) == "pages", "page is not a directory");
        found = cache_.emplace(bounds, std::make_pair(sha, std::move(loaded))).first;
    }
    require(sha == found->second.first, "conflicting page digests");
    return found->second.second;
}

const Json* Index::find(const Path& parts) const {
    auto* node = &root_;
    unsigned depth = 0;
    for (const auto& key : parts) {
        node = &resolve(*node);
        while (kind(*node) == "pages") {
            require(++depth <= max_depth, "too many pages");
            node = &resolve(select(node->at("index"), key));
        }
        if (kind(*node) != "dir")
            return nullptr;
        auto& entries = node->at("index");
        auto it = entries.find(key);
        if (it == entries.end())
            return nullptr;
        node = &*it;
    }
    return node;
}

Json Index::lookup(const std::string& path) const {
    const auto* entry = find(split(path));
    if (!entry)
        return nullptr;
    if (kind(*entry) == "dir" || kind(*entry) == "pages")
        return Json{{"type", "dir"}};
    return *entry;
}

void Index::visit(const Json& input, Named& output, const std::string& prefix, bool recursive,
                  unsigned depth, unsigned page_depth, const std::string& lo,
                  const std::string& hi) const {
    require(page_depth <= max_depth, "page nesting limit exceeded");
    const auto& node = resolve(input);
    if (!is_dir(node))
        return;
    const auto& entries = node.at("index");
    bool pages = kind(node) == "pages";
    for (auto it = entries.begin(); it != entries.end(); ++it) {
        const auto& key = it.key();
        if (pages) {
            auto next = std::next(it);
            const auto& upper = next == entries.end() ? hi : next.key();
            const auto& lower = key.empty() ? lo : key;
            require(lower >= lo && (hi.empty() || upper <= hi) && (upper.empty() || lower < upper),
                    "bad nested page bounds");
            visit(*it, output, prefix, recursive, depth, page_depth + 1, lower, upper);
            continue;
        }
        require(depth < max_depth, "directory nesting limit exceeded");
        require(key >= lo && (hi.empty() || key < hi), "name outside page bounds");
        auto path = prefix + key;
        auto& type = kind(*it);
        require(output.size() < 8'000'000, "too many directory entries");
        output.emplace_back(path, type == "pages" ? "dir" : type);
        if (recursive && is_dir(*it))
            visit(*it, output, path + "/", true, depth + 1, page_depth, "", "");
    }
}
Named Index::list(const std::string& path, bool recursive) const {
    Named entries;
    auto* node = find(split(path));
    if (node)
        visit(*node, entries, "", recursive, 0, 0, "", "");
    return entries;
}
} // namespace tp

namespace tp {
void Index::set_meta(Json meta) {
    if (!meta.is_object())
        throw std::invalid_argument("meta must be a mapping");
    meta_ = std::move(meta);
}

Json& Index::bucket(Json& dir, const std::string& key) {
    Json* node = &dir;
    for (unsigned depth = 0; depth <= max_depth; ++depth) {
        if (kind(*node) == "dir_index_ref")
            *node = resolve(*node);
        if (kind(*node) == "dir")
            return node->at("index");
        if (kind(*node) != "pages")
            throw std::invalid_argument("path crosses a non-directory");
        node = &select(node->at("index"), key);
    }
    throw FormatError("page depth limit exceeded");
}

Json& Index::mutable_directory(const Path& path, std::size_t count, bool create) {
    Json* current = &root_;
    for (std::size_t i = 0; i < count; ++i) {
        auto& entries = bucket(*current, path[i]);
        if (!entries.contains(path[i])) {
            if (!create)
                throw std::out_of_range("missing directory");
            entries[path[i]] = directory();
        }
        current = &entries.at(path[i]);
        if (!is_dir(*current))
            throw std::invalid_argument("not a directory");
    }
    return *current;
}

void Index::mkdir(const std::string& path) {
    auto parts = edit_path(path);
    mutable_directory(parts, parts.size(), true);
}

void Index::put(const std::string& path, Json entry) {
    auto parts = edit_path(path);
    if (is_dir(entry))
        throw std::invalid_argument("use mkdir for directories");
    validate_leaf(entry, unbounded);
    auto& parent = mutable_directory(parts, parts.size() - 1, true);
    auto& entries = bucket(parent, parts.back());
    if (entries.contains(parts.back()) && is_dir(entries.at(parts.back())))
        throw std::invalid_argument("remove directory before replacing it");
    entries[parts.back()] = std::move(entry);
}

void Index::erase(const std::string& path, bool recursive) {
    auto parts = edit_path(path);
    auto* entry = find(parts);
    if (!entry)
        throw std::out_of_range("missing path");
    if (is_dir(*entry) && !recursive && !list(path, false).empty())
        throw std::invalid_argument("nonempty directory requires recursive=True");
    auto& parent = mutable_directory(parts, parts.size() - 1, false);
    bucket(parent, parts.back()).erase(parts.back());
}

void Index::move(const std::string& source, const std::string& dest) {
    auto from = edit_path(source), to = edit_path(dest);
    auto* node = find(from);
    if (!node)
        throw std::out_of_range("missing source");
    if (from == to)
        return;
    if (find(to))
        throw std::invalid_argument("destination already exists");
    if (to.size() > from.size() && std::equal(from.begin(), from.end(), to.begin()))
        throw std::invalid_argument("destination inside source");
    if (to.size() > from.size() && is_dir(*node)) {
        for (const auto& item : list(source, true)) {
            const auto& path = item.first;
            require(to.size() + 1 + std::count(path.begin(), path.end(), '/') <= max_depth,
                    "move exceeds directory nesting limit");
        }
    }
    Json entry = *node;
    auto& parent = mutable_directory(to, to.size() - 1, true);
    bucket(parent, to.back())[to.back()] = std::move(entry);
    erase(source, true);
}

// Small subtrees stay inline. Only materialized pages are rebuilt; an opaque
// dir_index_ref is already a valid pointer into the immutable prefix.
void Index::freeze(Json& dir, const StorePage& store, Size budget) const {
    auto& children = dir.at("index");
    const bool branches = kind(dir) == "pages";
    std::vector<std::pair<Size, std::string>> candidates;
    for (auto& [name, child] : children.items()) {
        if (!is_dir(child) || kind(child) == "dir_index_ref")
            continue;
        freeze(child, store, budget);
        if (branches)
            child = store(pack(child));
        else
            candidates.emplace_back(pack(child).size(), name);
    }
    auto size = pack(dir).size();
    if (size <= budget)
        return;
    std::sort(candidates.begin(), candidates.end(), [](const auto& a, const auto& b) {
        return a.first == b.first ? a.second < b.second : a.first > b.first;
    });
    for (const auto& [n, key] : candidates) {
        if (size <= budget || n <= 160)
            break;
        auto& child = children.at(key);
        child = store(pack(child));
        size = size - n + pack(child).size();
    }
    if (size <= budget)
        return;

    // Partition by component, not by a hash of the whole path. A lower bound
    // can survive deletion of the first key. Allow an oversize pair to ensure
    // progress even when the names themselves are larger than the page target.
    while (dir.at("index").size() > 2 && pack(dir).size() > budget) {
        const bool split_branches = kind(dir) == "pages";
        Json upper = Json::object();
        Json page = {{"type", kind(dir)}, {"index", Json::object()}};
        auto& chunk = page.at("index");
        Size used = 32;
        std::string lower;
        for (auto& [key, entry] : dir.at("index").items()) {
            auto n = pack(key).size() + pack(entry).size();
            if (chunk.size() >= 2 && used + n > budget) {
                upper[lower] = store(pack(page));
                chunk.clear();
                lower = key;
                used = 32;
            }
            const bool first = chunk.empty();
            chunk[split_branches && first ? "" : key] = std::move(entry);
            used += n;
        }
        upper[lower] = store(pack(page));
        dir = Json{{"type", "pages"}, {"index", std::move(upper)}};
    }
}

Bytes Index::encode(const StorePage& store, Size target) {
    if (version_ != 4 || target < 512 || target > (16u << 20))
        throw std::invalid_argument("invalid v4 page budget");
    freeze(root_, store, target);
    // The encoder consumes this index. Do not retain dangling references to
    // new pages in a reader that is pinned to the old source.
    Json record = Json::object();
    record["meta"] = std::move(meta_);
    record["tree"] = std::move(root_);
    return pack(record);
}
} // namespace tp
