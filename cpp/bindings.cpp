#include "core.hpp"
#include <cmath>
#include <nanobind/nanobind.h>
#include <nanobind/stl/pair.h>
#include <nanobind/stl/string.h>
#include <nanobind/stl/vector.h>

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
            d[nb::cast<std::string>(k)] = native(v, depth + 1);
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
        return nb::cast<std::string>(obj);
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
} // namespace

NB_MODULE(_core, m) {
    nb::exception<FormatError>(m, "FormatError", PyExc_ValueError);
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
    nb::class_<Index>(m, "Index")
        .def(nb::init<bool>())
        .def("__init__",
             [](Index* self, nb::bytes data, unsigned version, Size limit, bool encrypted) {
                 new (self) Index(view(data), version, limit, encrypted);
             })
        .def_prop_ro("meta", [](const Index& index) { return python(index.meta()); })
        .def_prop_ro("blob_length", &Index::blob_length)
        .def("lookup",
             [](const Index& index, const std::string& path) { return python(index.lookup(path)); })
        .def("list", &Index::list)
        .def("set_loader",
             [](Index& index, nb::callable cb) {
                 index.set_loader(
                     [callback = std::move(cb)](Size start, Size end, const std::string& sha) {
                         auto result = nb::cast<nb::bytes>(callback(start, end, sha));
                         return std::string(view(result));
                     });
             })
        .def("set_meta", [](Index& index, nb::dict meta) { index.set_meta(native(meta)); })
        .def("put", [](Index& index, const std::string& path,
                       nb::dict entry) { index.put(path, native(entry)); })
        .def("mkdir", &Index::mkdir)
        .def("remove", &Index::erase)
        .def("move", &Index::move)
        .def("encode",
             [](Index& index, nb::callable cb, Size budget) {
                 return as_bytes(index.encode(
                     [&cb](const Bytes& page) { return native(cb(as_bytes(page))); }, budget));
             })
        .def("clear_cache", &Index::clear_cache);
}
