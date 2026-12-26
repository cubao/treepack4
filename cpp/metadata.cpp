#include "core.hpp"
#include <cmath>

namespace tp {
namespace {
// Build the metadata one event at a time. Do not reserve memory from an
// untrusted array/map count, or let duplicate keys overwrite earlier entries.
class Metadata : public nlohmann::json_sax<Json> {
    using Frame = std::pair<Json*, std::string>;
    std::vector<Frame> stack;
    Size nodes = 0;

    Json& add(Json value) {
        require(++nodes <= 8'000'000, "metadata node limit exceeded");
        if (stack.empty())
            return root = std::move(value);
        auto& [parent, key] = stack.back();
        if (parent->is_array()) {
            parent->push_back(std::move(value));
            return parent->back();
        }
        return (*parent)[key] = std::move(value);
    }
    bool enter(Json obj, std::size_t count) {
        // A v4 component uses two maps (node and index), and a file may
        // carry its own nested attributes.
        require(stack.size() < 3 * max_depth + 16 && count <= 8'000'000,
                "metadata nesting or size limit exceeded");
        auto& node = add(std::move(obj));
        stack.emplace_back(&node, "");
        return true;
    }
    bool leave() {
        require(!stack.empty(), "invalid metadata");
        stack.pop_back();
        return true;
    }
    static void check_string(const std::string& text) {
        // MessagePack string payloads, unlike binary values, must be valid UTF-8.
        if (std::any_of(text.begin(), text.end(), [](unsigned char c) { return c >= 128; }))
            (void)Json(text).dump();
    }

  public:
    Json root;
    bool null() override {
        add(nullptr);
        return true;
    }
    bool boolean(bool v) override {
        add(v);
        return true;
    }
    bool number_integer(number_integer_t v) override {
        add(v);
        return true;
    }
    bool number_unsigned(number_unsigned_t v) override {
        add(v);
        return true;
    }
    bool number_float(number_float_t v, const string_t&) override {
        require(std::isfinite(v), "non-finite number");
        add(v);
        return true;
    }
    bool string(string_t& v) override {
        check_string(v);
        add(std::move(v));
        return true;
    }
    bool binary(binary_t& v) override {
        require(!v.has_subtype(), "unsupported MessagePack extension");
        add(std::move(v));
        return true;
    }
    bool start_object(std::size_t count) override {
        return enter(Json::object(), count);
    }
    bool key(string_t& v) override {
        check_string(v);
        auto& [parent, key] = stack.back();
        require(!parent->contains(v), "duplicate metadata key");
        key = std::move(v);
        return true;
    }
    bool end_object() override {
        return leave();
    }
    bool start_array(std::size_t count) override {
        return enter(Json::array(), count);
    }
    bool end_array() override {
        return leave();
    }
    bool parse_error(std::size_t, const std::string&, const nlohmann::detail::exception&) override {
        return false;
    }
};
} // namespace

Json unpack(View data) {
    Metadata builder;
    try {
        require(Json::sax_parse(data.begin(), data.end(), &builder, Json::input_format_t::msgpack),
                "invalid MessagePack");
    } catch (const Json::exception&) {
        throw FormatError("invalid metadata");
    }
    return std::move(builder.root);
}
Bytes pack(const Json& node) {
    return Json::to_msgpack(node);
}
} // namespace tp
