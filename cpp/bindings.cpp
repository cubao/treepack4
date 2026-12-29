#include "core.hpp"
#include <algorithm>
#include <cmath>
#include <memory>
#include <nanobind/nanobind.h>
#include <nanobind/stl/string.h>
#include <nanobind/stl/string_view.h>

namespace nb = nanobind;
using namespace tp;
namespace {
View view(const nb::bytes& b) {
    return {b.c_str(), b.size()};
}
template <typename T>
nb::bytes as_bytes(const T& data) {
    return nb::bytes(data.data(), data.size());
}

nb::object python(const Json& value) {
    if (value.is_object()) {
        nb::dict d;
        for (const auto& [k, v] : value.items())
            d[nb::cast(k)] = python(v);
        return d;
    }
    if (value.is_array()) {
        nb::list a;
        for (const auto& item : value)
            a.append(python(item));
        return a;
    }
    if (value.is_string())
        return nb::cast(value.get_ref<const std::string&>());
    if (value.is_binary())
        return as_bytes(value.get_binary());
    if (value.is_number_unsigned())
        return nb::cast(value.get<Size>());
    if (value.is_number_integer())
        return nb::cast(value.get<std::int64_t>());
    if (value.is_number_float())
        return nb::float_(value.get<double>());
    if (value.is_boolean())
        return nb::bool_(value.get<bool>());
    return nb::none();
}

// A Python str can contain lone surrogates, including JSON escape sequences.
std::string metadata_text(nb::handle obj) {
    std::string text;
    if (!nb::try_cast(obj, text))
        throw nb::value_error("metadata text must be valid UTF-8");
    return text;
}

Json native(nb::handle obj, unsigned depth = 0) {
    if (depth > max_depth)
        throw nb::value_error("metadata nesting limit exceeded");
    if (obj.is_none())
        return nullptr;
    if (nb::isinstance<nb::dict>(obj)) {
        auto d = Json::object();
        for (auto [k, v] : nb::borrow<nb::dict>(obj)) {
            if (!nb::isinstance<nb::str>(k))
                throw nb::type_error("expected string key");
            d[metadata_text(k)] = native(v, depth + 1);
        }
        return d;
    }
    if (nb::isinstance<nb::list>(obj) || nb::isinstance<nb::tuple>(obj)) {
        auto a = Json::array();
        for (auto item : obj)
            a.push_back(native(item, depth + 1));
        return a;
    }
    if (nb::isinstance<nb::str>(obj))
        return metadata_text(obj);
    if (nb::isinstance<nb::bytes>(obj)) {
        const auto s = view(nb::borrow<nb::bytes>(obj));
        return Json::binary(Bytes(s.begin(), s.end()));
    }
    if (nb::isinstance<nb::bool_>(obj))
        return nb::cast<bool>(obj);
    if (nb::isinstance<nb::int_>(obj)) {
        std::int64_t signed_value;
        if (nb::try_cast(obj, signed_value))
            return signed_value;
        Size unsigned_value;
        if (nb::try_cast(obj, unsigned_value))
            return unsigned_value;
        throw nb::value_error("integer outside MessagePack range");
    }
    if (nb::isinstance<nb::float_>(obj)) {
        double value = nb::cast<double>(obj);
        if (!std::isfinite(value))
            throw nb::value_error("non-finite number");
        return value;
    }
    throw nb::type_error("expected a MessagePack-compatible value");
}

// Reuse Python field names and type strings throughout a bulk export.
// The mutable dictionaries and lists remain independent for each call.
struct Fields {
    nb::str type{"type"}, range{"range"}, sha{"stored_sha256"}, compressed{"compressed"},
        size{"original_size"};
    std::array<nb::str, 8> tags;
    Fields() {
        for (size_t i = 0; i < tags.size(); ++i)
            tags[i] = nb::str(label(static_cast<Kind>(i)));
    }
    const nb::str& tag(Kind k) const {
        return tags[static_cast<unsigned>(k)];
    }
};

nb::dict describe(const Node& node, const Fields& fields) {
    nb::dict result;
    if (!node.extra.empty())
        result = nb::cast<nb::dict>(python(node.extra));
    result[fields.type] = fields.tag(node.kind);
    if (node.kind == Kind::Page || node.kind == Kind::File) {
        nb::list bounds;
        bounds.append(node.start);
        bounds.append(node.end);
        result[fields.range] = bounds;
        if (node.has_digest)
            result[fields.sha] = hex(node.sha());
        if (node.kind == Kind::File) {
            result[fields.compressed] = node.compressed;
            if (node.has_size)
                result[fields.size] = node.original;
        }
    }
    return result;
}

nb::list list_entries(const Index& index, View path, bool recursive) {
    Fields fields;
    nb::list results;
    index.visit(path, recursive, [&](const Entry& e) {
        results.append(nb::make_tuple(e.path, fields.tag(e.node.kind)));
    });
    return results;
}

nb::list select_entries(const Index& index, bool values) {
    Fields fields;
    nb::list results;
    index.visit("", true, [&](const Entry& e) {
        if (values && e.node.kind == Kind::Value)
            results.append(nb::make_tuple(e.path, python(e.node.extra.at("value"))));
        if (!values && (e.node.kind == Kind::Mount || e.node.kind == Kind::External))
            results.append(nb::make_tuple(e.path, fields.tag(e.node.kind)));
    });
    return results;
}

nb::tuple file_info(const Node* node) {
    return nb::make_tuple(node->start, node->end, node->compressed,
                          node->has_size ? nb::cast(node->original) : nb::none(),
                          as_bytes(node->sha()));
}

nb::object content(const Node* node) {
    if (!node)
        return nb::none();
    if (node->kind != Kind::File)
        return describe(*node, Fields{});
    return file_info(node);
}

void prefetch(const Index& index, View path, bool recursive, nb::callable load) {
    const auto* node = index.find(path);
    if (!node || !node->directory())
        return;
    auto supply = [&](const Node& page, Size first, Size stop) {
        auto raw =
            nb::cast<nb::bytes>(load(page.start, page.end, as_bytes(page.sha()), first, stop));
        index.supply(page.start, page.end, page.sha(), view(raw));
    };
    while (index.pending(*node, recursive, supply)) {
        // Loading one level can reveal another set of adjacent page references.
    }
}

size_t scan(const Index& index, Size limit, nb::callable verify) {
    size_t count = 0;
    index.visit_blocks([&](const Blocks& blocks) {
        count = blocks.size();
        for (size_t i = 0; i < count;) {
            auto start = blocks[i]->start, end = blocks[i]->end;
            auto stop = i + 1;
            if (end - start <= limit) {
                // Adjacent or overlapping extents have no gap to skip. Even
                // shared extents are verified separately for each descriptor.
                while (stop < count && blocks[stop]->start <= end &&
                       blocks[stop]->end - start <= limit) {
                    end = std::max(end, blocks[stop]->end);
                    ++stop;
                }
            }
            // Bound Python object allocation independently of the I/O window.
            while (i < stop) {
                nb::list batch;
                auto next = std::min(i + 8192, stop);
                for (; i < next; ++i)
                    batch.append(file_info(blocks[i]));
                verify(start, end, batch);
            }
        }
    });
    return count;
}

// Record each mount's insertion point in the result. Python can then invoke
// the caller's resolvers outside the native traversal, in directory order.
nb::list files(const Index& index, nb::list* mounts = nullptr) {
    nb::list results;
    index.visit("", true, [&](const Entry& e) {
        if (e.node.listed_file())
            results.append(nb::cast(e.path));
        else if (mounts && e.node.kind == Kind::Mount)
            mounts->append(nb::make_tuple(nb::len(results), e.path, python(e.node.extra)));
    });
    return results;
}

nb::dict resolve_tree(const Index& index, nb::list* mounts = nullptr) {
    Fields fields;
    std::vector<nb::dict> dirs(1);
    index.visit("", true, [&](const Entry& e) {
        dirs.resize(e.depth + 1);
        auto key = nb::cast(e.name);
        if (e.node.directory()) {
            nb::dict child;
            dirs.back()[key] = child;
            dirs.push_back(std::move(child));
        } else {
            dirs.back()[key] = describe(e.node, fields);
            if (mounts && e.node.kind == Kind::Mount)
                mounts->append(nb::make_tuple(e.path, dirs.back(), key));
        }
    });
    return dirs.front();
}

void put_blob(Index& index, const std::string& path, Size start, Size end, bool compressed,
              Size original, nb::bytes digest, nb::handle attrs) {
    Node node;
    node.kind = Kind::File;
    node.start = start;
    node.end = end;
    node.has_size = true;
    node.original = original;
    node.compressed = compressed;
    node.set_sha(view(digest));
    if (!attrs.is_none()) {
        node.extra = native(attrs);
        node.validate_attributes();
    }
    index.put(path, std::move(node));
}

void repack(const Index& index, Index& dest, nb::callable copy, nb::callable missing, Size chunk) {
    index.repack(
        dest,
        [&](Size start, Size end, const std::vector<Node*>& batch) {
            nb::list items;
            for (auto* n : batch)
                items.append(nb::make_tuple(n->end - n->start, as_bytes(n->sha())));
            auto hashes = nb::cast<nb::list>(copy(start, end, items));
            size_t i = 0;
            for (auto* n : batch) {
                if (!n->has_digest) {
                    require(i < nb::len(hashes), "missing file digest");
                    n->set_sha(view(nb::cast<nb::bytes>(hashes[i++])));
                    require(n->has_digest, "invalid digest");
                }
            }
            require(i == nb::len(hashes), "unexpected file digests");
        },
        [&](const std::string& path) { return nb::cast<Size>(missing(path)); }, chunk);
}
} // namespace

#ifdef __EMSCRIPTEN__
void bind_pyodide(nb::module_& m);
#endif

NB_MODULE(_core, m) {
    nb::exception<FormatError>(m, "FormatError", PyExc_ValueError);
#ifdef __EMSCRIPTEN__
    bind_pyodide(m);
#endif
    m.attr("HEADER_SIZE") = header_size;
    m.attr("FOOTER_SIZE") = footer_size;
    m.def("header", [](nb::bytes b) { return python(header(view(b))); });
    m.def("make_header", [](nb::bytes id, nb::bytes enc, bool work) {
        return as_bytes(make_header(view(id), view(enc), work));
    });
    m.def("footer", [](nb::bytes b, nb::bytes id, Size end, bool work) {
        return python(footer(view(b), view(id), end, work));
    });
    m.def("footer_prefix", [](Size generation, Size previous, Size offset, Size size, nb::bytes id,
                              nb::bytes digest) {
        return as_bytes(footer_prefix(generation, previous, offset, size, view(id), view(digest)));
    });
    auto fields = std::make_shared<Fields>();
    nb::class_<Index>(m, "Index")
        .def(nb::init<bool>())
        .def("__init__",
             [](Index* self, nb::bytes data, unsigned version, Size limit, bool encrypted) {
                 new (self) Index(view(data), version, limit, encrypted);
             })
        .def_prop_ro("meta", [](const Index& index) { return python(index.meta()); })
        .def_prop_ro("blob_length", &Index::blob_length)
        .def_prop_ro("pages_start", &Index::pages_start)
        .def("lookup",
             [fields](const Index& index, View path) -> nb::object {
                 auto* node = index.find(path);
                 if (!node)
                     return nb::none();
                 return describe(*node, *fields);
             })
        .def("content", [](const Index& index, View path) { return content(index.find(path)); })
        .def("locate",
             [](const Index& index, View path) {
                 View rest;
                 const auto* node = index.find(path, &rest);
                 return nb::make_tuple(content(node), rest);
             })
        .def("prefetch", &prefetch)
        .def("repack", &repack)
        .def("files", [](const Index& index) { return files(index); })
        .def("files_and_mounts",
             [](const Index& index) {
                 nb::list mounts;
                 return nb::make_tuple(files(index, &mounts), mounts);
             })
        .def("scan", &scan)
        .def("resolve_tree", [](const Index& index) { return resolve_tree(index); })
        .def("tree_and_mounts",
             [](const Index& index) {
                 nb::list mounts;
                 return nb::make_tuple(resolve_tree(index, &mounts), mounts);
             })
        .def("put_blob", &put_blob, nb::arg(), nb::arg(), nb::arg(), nb::arg(), nb::arg(),
             nb::arg(), nb::arg().none())
        .def("list", &list_entries)
        .def("select", &select_entries)
        .def("set_loader",
             [](Index& index, nb::callable cb) {
                 index.set_loader([callback = std::move(cb)](Size start, Size end, View sha) {
                     auto result = nb::cast<nb::bytes>(callback(start, end, as_bytes(sha)));
                     return std::string(view(result));
                 });
             })
        .def("set_meta", [](Index& index, nb::dict meta) { index.set_meta(native(meta)); })
        .def("put", [](Index& index, const std::string& path,
                       nb::dict entry) { index.put(path, Node::from_object(native(entry), 4)); })
        .def("mkdir", &Index::mkdir)
        .def("remove", &Index::erase)
        .def("move", &Index::move)
        .def("encode",
             [](Index& index, nb::callable cb, Size budget, Size pages_start) {
                 return as_bytes(index.encode(
                     [&cb](const Bytes& page) {
                         auto result = nb::cast<nb::tuple>(cb(as_bytes(page)));
                         require(nb::len(result) == 3, "invalid stored page");
                         Node ref;
                         ref.kind = Kind::Page;
                         ref.start = nb::cast<Size>(result[0]);
                         ref.end = nb::cast<Size>(result[1]);
                         ref.set_sha(view(nb::cast<nb::bytes>(result[2])));
                         return ref;
                     },
                     budget, pages_start));
             })
        .def("clear_cache", &Index::clear_cache);
}
