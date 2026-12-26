#include "core.hpp"
#include <limits>

namespace tp {
namespace {
constexpr char tail_magic[] = "TP4END\r\n";

Size integer(View s, std::size_t pos, std::size_t width = 8) {
    require(pos <= s.size() && width <= s.size() - pos, "truncated integer");
    Size n = 0;
    for (std::size_t i = 0; i < width; ++i)
        n |= Size(static_cast<unsigned char>(s[pos + i])) << (i * 8);
    return n;
}

void append(std::string& out, Size value, unsigned n = 8) {
    for (unsigned i = 0; i < n; ++i) {
        out.push_back(static_cast<char>(value & 255));
        value >>= 8;
    }
}

Json bin(View s) {
    return Json::binary(Bytes(s.begin(), s.end()));
}
} // namespace

Json header(View input) {
    require(input.size() >= 24 && input.substr(0, 8) == "TreePack", "invalid TreePack header");
    const Size minor = integer(input, 12, 4);
    const Size patch = integer(input, 16, 4);
    require(integer(input, 8, 4) == 0 &&
                ((minor == 0 && patch == 1) || (minor >= 2 && minor <= 4 && patch == 0)),
            "unsupported TreePack version");
    const Size v = minor == 0 ? 1 : minor;
    const Size flags = v < 3 ? 0 : integer(input, 20, 4);
    require(flags <= (v == 4 ? 3 : 1), "unknown flags");
    Json out = {{"version", v}, {"encrypted", bool(flags & 1)}, {"work", bool(flags & 2)}};
    if (v == 4) {
        require(input.size() >= header_size, "truncated v4 header");
        out["id"] = bin(input.substr(24, 16));
        const auto enc = input.substr(40, 40);
        require((flags & 1) || enc.find_first_not_of('\0') == View::npos,
                "unexpected encryption parameters");
        out["enc"] = bin(enc);
    } else {
        const Size extra = v == 3 ? integer(input, 24, 4) : 0;
        const Size length = integer(input, v == 3 ? 28 : 20, 4);
        require(extra == ((flags & 1) ? 40 : 0), "invalid EncInfo length");
        require(length && length <= 0x7fffffff, "invalid root size");
        out["start"] = v == 3 ? 32 + extra : 24;
        out["size"] = length;
    }
    return out;
}

std::string make_header(View id, View enc, bool work) {
    require(id.size() == 16 && (enc.empty() || enc.size() == 40), "invalid v4 header fields");
    std::string out = "TreePack";
    append(out, 0, 4);
    append(out, 4, 4);
    append(out, 0, 4);
    append(out, (!enc.empty() ? 1 : 0) | (work ? 2 : 0), 4);
    out.append(id);
    out.append(enc);
    out.resize(header_size, '\0');
    return out;
}

Json footer(View raw, View id, Size end, bool work) {
    require(raw.size() == footer_size && raw.substr(0, 8) == tail_magic, "missing v4 footer");
    require(end >= header_size + footer_size && integer(raw, 16) == end && raw.substr(48, 16) == id,
            "wrong commit length or archive identity");
    const auto generation = integer(raw, 8);
    const auto previous = integer(raw, 24);
    const auto start = integer(raw, 32);
    const auto size = integer(raw, 40);
    require(start >= header_size && start < end - footer_size && size == end - footer_size - start,
            "invalid root range");
    require((generation == 1 && previous == 0) ||
                (work && generation > 1 && previous > header_size && previous < start &&
                 start - previous >= footer_size),
            "invalid predecessor or generation");
    return {{"generation", generation},
            {"previous", previous},
            {"start", start},
            {"size", size},
            {"digest", bin(raw.substr(64, 32))},
            {"commit", bin(raw.substr(96))}};
}

std::string footer_prefix(Size generation, Size previous, Size offset, Size size, View id,
                          View digest) {
    require(id.size() == 16 && digest.size() == 32 && size &&
                size <= std::numeric_limits<Size>::max() - footer_size &&
                offset <= std::numeric_limits<Size>::max() - footer_size - size,
            "invalid footer fields");
    std::string out(tail_magic);
    for (Size value : {generation, offset + size + footer_size, previous, offset, size})
        append(out, value);
    out.append(id);
    out.append(digest);
    return out;
}

Size number(const Json& item) {
    require(item.is_number_unsigned() ||
                (item.is_number_integer() && item.get<std::int64_t>() >= 0),
            "expected nonnegative integer");
    return item.get<Size>();
}

std::pair<Size, Size> range(const Json& node) {
    require(node.contains("range"), "missing range");
    const auto& r = node.at("range");
    require(r.is_array() && r.size() == 2, "invalid range");
    auto s = number(r[0]), e = number(r[1]);
    require(s <= e, "reversed range");
    return {s, e};
}

Path split(const std::string& path) {
    Path pieces;
    std::size_t pos = 0;
    while (pos < path.size()) {
        const auto end = path.find('/', pos);
        if (end != pos)
            pieces.push_back(path.substr(pos, end - pos));
        require(pieces.size() <= max_depth, "path too deep");
        if (end == std::string::npos)
            break;
        pos = end + 1;
    }
    return pieces;
}
} // namespace tp
