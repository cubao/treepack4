#pragma once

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

using LoadPage = std::function<std::string(Size, Size, const std::string&)>;
using StorePage = std::function<Json(const Bytes&)>;
using Named = std::vector<std::pair<std::string, std::string>>;

// A page reference stays opaque until visited. Edits copy only the path to the changed
// node, keeping untouched references stable even if their contents have been cached.
class Index {
  public:
    explicit Index(bool encrypted);
    Index(View raw, unsigned version, Size limit, bool encrypted);
    const Json& meta() const {
        return meta_;
    }
    Size blob_length() const {
        return blob_length_;
    }
    void set_meta(Json meta);
    const Json& root() const {
        return root_;
    }
    void set_loader(LoadPage loader) {
        loader_ = std::move(loader);
    }
    Json lookup(const std::string& path) const;
    Named list(const std::string& path, bool recursive) const;
    void put(const std::string& path, Json entry);
    void mkdir(const std::string& path);
    void erase(const std::string& path, bool recursive);
    void move(const std::string& source, const std::string& dest);
    Bytes encode(const StorePage& store, Size target);
    void clear_cache() const {
        cache_.clear();
    }

  private:
    Json meta_, root_;
    unsigned version_ = 4;
    Size blob_length_ = 0;
    bool encrypted_ = false;
    LoadPage loader_;
    mutable std::map<std::pair<Size, Size>, std::pair<std::string, Json>> cache_;

    void normalize(Json& node, Size limit, unsigned depth) const;
    void validate_leaf(const Json& node, Size limit) const;
    const Json& resolve(const Json& dir) const;
    const Json* find(const Path& parts) const;
    void visit(const Json& node, Named& output, const std::string& prefix, bool recursive,
               unsigned depth, unsigned page_depth, const std::string& lo,
               const std::string& hi) const;
    Json& mutable_directory(const Path& path, std::size_t count, bool create);
    Json& bucket(Json& dir, const std::string& key);
    void freeze(Json& dir, const StorePage& store, Size budget) const;
};
} // namespace tp
