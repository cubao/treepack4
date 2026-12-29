#pragma once

#include <array>
#include <cstdint>
#include <functional>
#include <map>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include <nlohmann/json.hpp>

namespace tp {
using Json = nlohmann::json;
using Size = std::uint64_t;
using View = std::string_view;
using Bytes = std::vector<std::uint8_t>;

struct FormatError : std::runtime_error {
    using std::runtime_error::runtime_error;
};
inline void require(bool test, const char* message) {
    if (!test)
        throw FormatError(message);
}

constexpr Size header_size = 80;
constexpr Size footer_size = 128;
constexpr unsigned max_depth = 256;
constexpr Size max_items = 8'000'000;
Json header(View input);
std::string make_header(View id, View enc, bool work);
Json footer(View raw, View id, Size end, bool work);
std::string footer_prefix(Size generation, Size previous, Size offset, Size size, View id,
                          View digest);
Json unpack(View data);
Bytes pack(const Json& node);
Size number(const Json& item);
std::pair<Size, Size> range(const Json& node);
using Path = std::vector<std::string>;
Path split(const std::string& path);

enum class Kind : unsigned char { Dir, Pages, Page, File, Value, Link, Mount, External };
const char* label(Kind kind);
void check_name(View name);
std::string hex(View binary);
std::string unhex(View text);

// Store names once in their parent. Only optional attributes and special entries
// need a generic MessagePack object. Ranges and digests stay in native form.
struct Node {
    using Children = std::map<std::string, Node, std::less<>>;
    Kind kind = Kind::Dir;
    bool compressed = false;
    bool has_size = false;
    bool has_digest = false;
    Size start = 0, end = 0, original = 0;
    std::array<char, 32> digest{};
    Json extra;
    Children children;

    View sha() const {
        return has_digest ? View(digest.data(), digest.size()) : View("");
    }
    void set_sha(View bytes);
    bool directory() const {
        return kind == Kind::Dir || kind == Kind::Pages || kind == Kind::Page;
    }
    bool listed_file() const {
        return kind == Kind::File || kind == Kind::Link || kind == Kind::External;
    }
    void validate_attributes() const;
    void validate(unsigned version, Size limit, bool encrypted) const;
    static Node from_object(Json entry, unsigned version);
};

using LoadPage = std::function<std::string(Size, Size, View)>;
using StorePage = std::function<Node(const Bytes&)>;
struct Entry {
    const std::string& path;
    const std::string& name;
    const Node& node;
    unsigned depth;
};
using Visit = std::function<void(const Entry&)>;
using Blocks = std::vector<const Node*>;
using VisitBlocks = std::function<void(const Blocks&)>;
using RequestPage = std::function<void(const Node&, Size, Size)>;
using Copy = std::function<void(Size, Size, const std::vector<Node*>&)>;
using MissingSize = std::function<Size(const std::string&)>;

struct Record {
    Json meta;
    Node tree;
    Size blob_length = 0, pages_start = 0;
};

Record decode_root(View raw, unsigned version, Size limit, bool encrypted);
Node decode_page(View raw, unsigned version, Size limit, bool encrypted, Size pages_start);
Bytes encode_root(const Json& meta, Node& root, const StorePage& store, Size target,
                  Size pages_start);

// A page reference stays opaque until visited. Edits materialize only the
// modified branches, even if other branches were loaded into the read cache.
class Index {
  public:
    explicit Index(bool encrypted);
    Index(View raw, unsigned version, Size limit, bool encrypted);
    const Json& meta() const {
        return record_.meta;
    }
    Size blob_length() const {
        return record_.blob_length;
    }
    Size pages_start() const {
        return record_.pages_start;
    }
    void set_meta(Json meta);
    void set_loader(LoadPage loader) {
        check_idle();
        loader_ = std::move(loader);
    }
    // With a remainder, stop at the first mount and return the unconsumed
    // path in the caller's storage. Ordinary lookups never cross a mount.
    const Node* find(View path, View* remainder = nullptr) const;
    // Report each missing page and its contiguous read window. Bindings
    // verify and decode each page separately before supplying its frame.
    std::size_t pending(const Node& node, bool recursive, const RequestPage& request) const;
    const Node& supply(Size start, Size end, View digest, View raw) const;
    void visit(View path, bool recursive, const Visit& emit) const;
    // File nodes in physical order. Borrowed pointers are valid throughout emit.
    void visit_blocks(const VisitBlocks& emit) const;
    void put(const std::string& path, Node entry);
    void mkdir(const std::string& path);
    void erase(const std::string& path, bool recursive);
    void move(const std::string& source, const std::string& dest);
    Bytes encode(const StorePage& store, Size target, Size pages_start);
    void repack(Index& dest, const Copy& transfer, const MissingSize& missing, Size chunk) const;
    void clear_cache() const {
        check_idle();
        cache_.clear();
    }

  private:
    Record record_;
    unsigned version_ = 4;
    bool encrypted_ = false;
    LoadPage loader_;
    mutable unsigned active_ = 0;
    void check_idle() const;
    mutable std::map<std::pair<Size, Size>, std::pair<std::string, Node>> cache_;

    const Node* cached(const Node& page) const;
    const Node& resolve(const Node& node) const;
    void traverse(const Node& node, std::string& path, bool recursive, unsigned depth,
                  unsigned pages, View lo, View hi, Size& count, const Visit& emit) const;
    Node& mutable_directory(const Path& path, std::size_t count, bool create);
    Node::Children& bucket(Node& dir, const std::string& key);
};
} // namespace tp
