#include "core.hpp"
#include <algorithm>
#include <cmath>
#include <emscripten/bind.h>
#include <memory>
#include <zstd.h>

namespace {
using namespace tp;
using emscripten::val;
constexpr Size safe = (Size{1} << 53) - 1;

Size offset(double value) {
    require(value >= 0 && value <= safe && value == std::floor(value), "invalid byte offset");
    return static_cast<Size>(value);
}
double js_size(Size value) {
    require(value <= safe, "offset exceeds JavaScript's safe integer range");
    return static_cast<double>(value);
}
val bytes(View v) {
    auto view = emscripten::typed_memory_view(v.size(), reinterpret_cast<const uint8_t*>(v.data()));
    return val::global("Uint8Array").new_(val(view));
}
val bytes(const Bytes& b) {
    return bytes({reinterpret_cast<const char*>(b.data()), b.size()});
}
val object() {
    return val::global("Object").call<val>("create", val::null());
}
val to_js(const Json& j) {
    if (j.is_null())
        return val::null();
    if (j.is_boolean())
        return val(j.get<bool>());
    if (j.is_string())
        return val(j.get_ref<const std::string&>());
    if (j.is_binary())
        return bytes(j.get_binary());
    if (j.is_number_unsigned() && j.get<Size>() > safe)
        return val(j.get<Size>());
    if (j.is_number_integer() && std::abs(j.get<double>()) > safe)
        return val(j.get<std::int64_t>());
    if (j.is_number())
        return val(j.get<double>());
    if (j.is_array()) {
        auto list = val::array();
        unsigned i = 0;
        for (auto& value : j)
            list.set(i++, to_js(value));
        return list;
    }
    auto obj = object();
    for (auto& [k, v] : j.items())
        obj.set(k, to_js(v));
    return obj;
}

// Do not let a C++ exception escape as an opaque numeric WASM handle.
template <class F>
val checked(F operation) {
    try {
        return operation();
    } catch (const std::exception& error) {
        return val::global("Error").new_(std::string(error.what()));
    }
}

std::size_t zcheck(std::size_t result) {
    if (ZSTD_isError(result))
        throw FormatError(ZSTD_getErrorName(result));
    return result;
}
struct Codec {
    std::unique_ptr<ZSTD_DCtx, decltype(&ZSTD_freeDCtx)> decoder{ZSTD_createDCtx(), ZSTD_freeDCtx};
    std::unique_ptr<ZSTD_CCtx, decltype(&ZSTD_freeCCtx)> encoder{ZSTD_createCCtx(), ZSTD_freeCCtx};

    Bytes compress(View raw, int level) {
        require(encoder != nullptr, "failed to allocate zstd encoder");
        Bytes out(ZSTD_compressBound(raw.size()));
        auto size =
            ZSTD_compressCCtx(encoder.get(), out.data(), out.size(), raw.data(), raw.size(), level);
        out.resize(zcheck(size));
        return out;
    }

    val decompress(const std::string& frame, unsigned limit) {
        return checked([&] {
            require(decoder != nullptr, "failed to allocate zstd decoder");
            require(zcheck(ZSTD_findFrameCompressedSize(frame.data(), frame.size())) ==
                        frame.size(),
                    "expected one zstd frame");
            auto size = ZSTD_getFrameContentSize(frame.data(), frame.size());
            require(size == ZSTD_CONTENTSIZE_UNKNOWN || size <= limit, "file exceeds decode limit");
            zcheck(ZSTD_DCtx_reset(decoder.get(), ZSTD_reset_session_only));
            zcheck(ZSTD_DCtx_setParameter(decoder.get(), ZSTD_d_windowLogMax, 27));
            ZSTD_inBuffer input{frame.data(), frame.size(), 0};
            Bytes result;
            for (;;) {
                auto pos = result.size();
                // Grow only as the frame produces bytes. Do not allocate from
                // an untrusted frame size before processing its payload.
                auto chunk = std::min<std::size_t>(ZSTD_DStreamOutSize(), limit - pos);
                if (size != ZSTD_CONTENTSIZE_UNKNOWN)
                    chunk = std::min<std::size_t>(chunk, size - pos);
                result.resize(pos + chunk);
                ZSTD_outBuffer output{result.data(), result.size(), pos};
                auto more = zcheck(ZSTD_decompressStream(decoder.get(), &output, &input));
                result.resize(output.pos);
                if (!more)
                    break;
                require(output.pos > pos && output.pos < limit,
                        "truncated or oversized zstd frame");
            }
            require(input.pos == input.size, "trailing bytes after zstd frame");
            return bytes(result);
        });
    }
    val zip(const std::string& data, int level) {
        return checked([&] { return bytes(compress(data, level)); });
    }
    val frame_size(const std::string& prefix) {
        return checked([&] {
            auto result = ZSTD_getFrameContentSize(prefix.data(), prefix.size());
            require(result != ZSTD_CONTENTSIZE_ERROR, "invalid zstd frame header");
            return result == ZSTD_CONTENTSIZE_UNKNOWN ? val::null() : val(js_size(result));
        });
    }
};

val describe(const Node& node) {
    auto entry = node.extra.empty() ? object() : to_js(node.extra);
    entry.set("type", std::string(label(node.kind)));
    if (node.kind == Kind::Page || node.kind == Kind::File) {
        auto range = val::array();
        range.set(0, js_size(node.start));
        range.set(1, js_size(node.end));
        entry.set("range", range);
        if (node.has_digest)
            entry.set("stored_sha256", hex(node.sha()));
        if (node.kind == Kind::File) {
            entry.set("compressed", node.compressed);
            if (node.has_size)
                entry.set("original_size", js_size(node.original));
        }
    }
    return entry;
}

struct Missing {
    Size start, end;
    std::string digest;
};
val request(Size start, Size end, View sha) {
    auto spec = val::object();
    spec.set("start", js_size(start));
    spec.set("end", js_size(end));
    spec.set("digest", hex(sha));
    return spec;
}

class Archive {
    std::unique_ptr<Index> index;

    // A flat plan avoids one JS object, path string and attribute map per
    // file. Both typed arrays are owned copies and survive WASM memory growth.
    val blocks() {
        std::vector<const Node*> ordered;
        index->visit("", true, [&](const Entry& e) {
            if (e.node.kind == Kind::File)
                ordered.push_back(&e.node);
        });
        auto order = [](const Node* a, const Node* b) {
            return a->start == b->start ? a->end < b->end : a->start < b->start;
        };
        if (!std::is_sorted(ordered.begin(), ordered.end(), order))
            std::sort(ordered.begin(), ordered.end(), order);
        std::vector<double> fields;
        fields.reserve(4 * ordered.size());
        Bytes hashes(32 * ordered.size());
        unsigned i = 0;
        for (auto* n : ordered) {
            fields.push_back(js_size(n->start));
            fields.push_back(js_size(n->end));
            fields.push_back(n->has_size ? js_size(n->original) : -1);
            fields.push_back(unsigned(n->compressed) | (unsigned(n->has_digest) << 1));
            if (n->has_digest)
                std::copy(n->digest.begin(), n->digest.end(), hashes.data() + i * 32);
            ++i;
        }
        auto info = val::object();
        auto view = emscripten::typed_memory_view(fields.size(), fields.data());
        info.set("fields", val::global("Float64Array").new_(val(view)));
        info.set("hashes", bytes(hashes));
        return info;
    }

    // Only descend through shards of this directory for listDir. Recursive
    // enumeration requests the current frontier in one round trip to JS.
    void pending(const Node& input, bool recursive, val& list, unsigned& count, unsigned depth,
                 Size& budget) {
        require(depth <= max_depth * 2 && budget-- > 0, "directory traversal limit exceeded");
        auto* node = &input;
        if (input.kind == Kind::Page) {
            node = index->cached(input);
            if (!node) {
                list.set(count++, request(input.start, input.end, input.sha()));
                return;
            }
        }
        if (node->kind == Kind::Pages || recursive)
            for (auto& [_, child] : node->children)
                if (child.directory())
                    pending(child, recursive, list, count, depth + 1, budget);
    }

  public:
    val load(const std::string& data, unsigned version, double limit, bool encrypted) {
        return checked([&] {
            if (version == 0)
                index = std::make_unique<Index>(encrypted);
            else
                index = std::make_unique<Index>(data, version, offset(limit), encrypted);
            index->set_loader([](Size a, Size b, View sha) -> std::string {
                throw Missing{a, b, std::string(sha)};
            });
            auto info = val::object();
            info.set("meta", to_js(index->meta()));
            info.set("blobLength", js_size(index->blob_length()));
            info.set("pagesStart", js_size(index->pages_start()));
            return info;
        });
    }
    val supply(double start, double end, const std::string& sha, const std::string& data) {
        return checked([&] {
            index->supply(offset(start), offset(end), sha.empty() ? std::string{} : unhex(sha),
                          data);
            return val::undefined();
        });
    }
    // An in-memory working file can load pages synchronously. Native edits
    // then touch only the affected branches, including on deeply paged trees.
    void edit_loader(val read) {
        index->set_loader([read](Size start, Size end, View sha) {
            auto data = read(js_size(start), js_size(end), hex(sha));
            require(!data.isNull(), "cannot read edit page");
            return data.as<std::string>();
        });
    }
    val repack(Archive& target, val digest, val missing) {
        return checked([&] {
            Size copied = 0;
            index->repack(
                *target.index,
                [&](Size start, Size end, const std::vector<Node*>& batch) {
                    copied += end - start;
                    for (auto* n : batch) {
                        if (n->has_digest)
                            continue;
                        auto hash = digest(js_size(n->start), js_size(n->end));
                        require(hash.isString(), "missing file digest");
                        n->set_sha(unhex(hash.as<std::string>()));
                    }
                },
                [&](const std::string& path) -> Size {
                    auto* n = index->find(path);
                    require(n && n->kind == Kind::File, "unresolved file size");
                    auto length = missing(js_size(n->start), js_size(n->end));
                    require(length.isNumber(), "missing legacy file size");
                    return offset(length.as<double>());
                },
                1 << 20);
            return val(js_size(copied));
        });
    }
    val query(const std::string& operation, const std::string& path) {
        return checked([&] {
            auto response = val::object();
            const Node* node;
            try {
                node = index->find(path);
            } catch (const Missing& page) {
                auto list = val::array();
                list.set(0, request(page.start, page.end, page.digest));
                response.set("pages", list);
                return response;
            }
            if (operation == "stat") {
                response.set("value", node ? describe(*node) : val::null());
                return response;
            }
            bool recursive = operation != "list";
            if (node && node->directory()) {
                auto list = val::array();
                unsigned count = 0;
                Size budget = max_items;
                pending(*node, recursive, list, count, 0, budget);
                if (count) {
                    response.set("pages", list);
                    return response;
                }
            }
            if (operation == "blocks") {
                response.set("value", blocks());
                return response;
            }
            if (operation == "tree") {
                // Use null-prototype dictionaries so all file names, including
                // "__proto__" and "constructor", are ordinary data keys.
                std::vector<val> stack{object()};
                index->visit("", true, [&](const Entry& e) {
                    while (stack.size() > e.depth + 1)
                        stack.pop_back();
                    auto item = e.node.directory() ? object() : describe(e.node);
                    stack.back().set(e.name, item);
                    if (e.node.directory())
                        stack.push_back(item);
                });
                response.set("value", stack.front());
                return response;
            }
            auto entries = val::array();
            unsigned i = 0;
            index->visit(path, recursive, [&](const Entry& e) {
                if (operation == "files") {
                    if (e.node.listed_file())
                        entries.set(i++, e.path);
                } else {
                    auto item = val::object();
                    item.set("name", e.path);
                    item.set("type", std::string(label(e.node.kind)));
                    if (operation == "entries")
                        item.set("entry", describe(e.node));
                    entries.set(i++, item);
                }
            });
            response.set("value", entries);
            return response;
        });
    }

    val change(const std::string& op, const std::string& path, const std::string& data) {
        return checked([&] {
            if (op == "mkdir")
                index->mkdir(path);
            else if (op == "remove")
                index->erase(path, false);
            else if (op == "removeTree")
                index->erase(path, true);
            else if (op == "move")
                index->move(path, data);
            else if (op == "meta")
                index->set_meta(unpack(data));
            else if (op == "put") {
                auto item = Node::from_object(unpack(data), 4);
                if (item.kind == Kind::File && !item.extra.empty())
                    item.validate_attributes();
                index->put(path, std::move(item));
            } else
                throw FormatError("unknown edit");
            return val::undefined();
        });
    }

    val encode(val store, unsigned target, double start) {
        return checked([&] {
            auto root = index->encode(
                [&](const Bytes& data) {
                    auto result = store(bytes(data));
                    require(!result.isNull(), "cannot store directory page");
                    Node ref;
                    ref.kind = Kind::Page;
                    ref.start = offset(result[0].as<double>());
                    ref.end = offset(result[1].as<double>());
                    ref.set_sha(unhex(result[2].as<std::string>()));
                    return ref;
                },
                target, offset(start));
            return bytes(root);
        });
    }

    void clear() {
        index->clear_cache();
    }
};

val read_header(const std::string& data) {
    return checked([&] { return to_js(header(data)); });
}
val write_header(const std::string& id, const std::string& enc, bool work) {
    return checked([&] { return bytes(make_header(id, enc, work)); });
}
val read_footer(const std::string& data, const std::string& id, double length, bool work) {
    return checked([&] { return to_js(footer(data, id, offset(length), work)); });
}
val write_footer(double generation, double previous, double start, double size,
                 const std::string& id, const std::string& digest) {
    return checked([&] {
        return bytes(footer_prefix(offset(generation), offset(previous), offset(start),
                                   offset(size), id, digest));
    });
}
} // namespace

EMSCRIPTEN_BINDINGS(treepack4) {
    using namespace emscripten;
    function("header", &read_header);
    function("footer", &read_footer);
    function("makeHeader", &write_header);
    function("footerPrefix", &write_footer);
    class_<Archive>("Archive")
        .constructor<>()
        .function("load", &Archive::load)
        .function("editLoader", &Archive::edit_loader)
        .function("repack", &Archive::repack)
        .function("supply", &Archive::supply)
        .function("query", &Archive::query)
        .function("change", &Archive::change)
        .function("encode", &Archive::encode)
        .function("clear", &Archive::clear);
    class_<Codec>("Codec")
        .constructor<>()
        .function("compress", &Codec::zip)
        .function("frameSize", &Codec::frame_size)
        .function("decompress", &Codec::decompress);
}
