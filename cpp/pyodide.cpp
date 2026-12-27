// Only linked into Pyodide wheels. Use the same zstd decoder as the JS bindings
// and Botan's C API so the extension itself stays on C++17.
#include "zstd_codec.hpp"
#include <botan/ffi.h>
#include <nanobind/nanobind.h>

namespace nb = nanobind;
using namespace tp;

namespace {
// Coalesced reads pass slices of a memoryview. Keep the exporter alive while
// the codec uses its buffer, without materializing another copy of the frame.
class Buffer {
    Py_buffer buf{};

  public:
    explicit Buffer(nb::handle obj) {
        if (PyObject_GetBuffer(obj.ptr(), &buf, PyBUF_SIMPLE) < 0)
            throw nb::python_error();
    }
    Buffer(const Buffer&) = delete;
    Buffer& operator=(const Buffer&) = delete;
    ~Buffer() {
        PyBuffer_Release(&buf);
    }
    const uint8_t* data() const {
        return static_cast<const uint8_t*>(buf.buf);
    }
    std::size_t size() const {
        return static_cast<std::size_t>(buf.len);
    }
    View view() const {
        return {static_cast<const char*>(buf.buf), size()};
    }
};
nb::bytes bytes(const Bytes& b) {
    return nb::bytes(b.data(), b.size());
}

struct InvalidTag : std::runtime_error {
    using std::runtime_error::runtime_error;
};

void check(int status) {
    if (status == BOTAN_FFI_ERROR_BAD_MAC)
        throw InvalidTag("authentication failed");
    if (status != BOTAN_FFI_SUCCESS)
        throw std::runtime_error(botan_error_description(status));
}

class Cipher {
    std::array<uint8_t, 32> key{};

  public:
    // The caller validates costs and fixes Argon2id parallelism to one lane.
    Cipher(const nb::bytes& secret, const nb::bytes& salt, unsigned iterations, unsigned memory) {
        const char* kdf = memory ? "Argon2id" : "PBKDF2(SHA-256)";
        check(botan_pwdhash(kdf, memory ? memory : iterations, memory ? iterations : 0,
                            memory ? 1 : 0, key.data(), key.size(), secret.c_str(), secret.size(),
                            Buffer(salt).data(), salt.size()));
    }
    ~Cipher() {
        botan_scrub_mem(key.data(), key.size());
    }

    template <uint32_t Direction>
    nb::bytes apply(nb::handle nonce, nb::handle block, const nb::bytes& aad) const {
        Buffer iv(nonce), input(block);
        botan_cipher_t raw = nullptr;
        check(botan_cipher_init(&raw, "ChaCha20Poly1305", Direction));
        std::unique_ptr<std::remove_pointer_t<botan_cipher_t>, decltype(&botan_cipher_destroy)>
            cipher(raw, botan_cipher_destroy);
        check(botan_cipher_set_key(raw, key.data(), key.size()));
        check(botan_cipher_set_associated_data(raw, Buffer(aad).data(), aad.size()));
        check(botan_cipher_start(raw, iv.data(), iv.size()));
        Bytes out(input.size() + (Direction == BOTAN_CIPHER_INIT_FLAG_ENCRYPT ? 16 : 0));
        std::size_t written = 0, consumed = 0;
        check(botan_cipher_update(raw, BOTAN_CIPHER_UPDATE_FLAG_FINAL, out.data(), out.size(),
                                  &written, input.data(), input.size(), &consumed));
        require(consumed == input.size(), "incomplete cipher input");
        return nb::bytes(out.data(), written);
    }
};
} // namespace

void bind_pyodide(nb::module_& m) {
    nb::exception<InvalidTag>(m, "InvalidTag");
    nb::class_<Cipher>(m, "Cipher")
        .def(nb::init<const nb::bytes&, const nb::bytes&, unsigned, unsigned>())
        .def("encrypt", &Cipher::apply<BOTAN_CIPHER_INIT_FLAG_ENCRYPT>)
        .def("decrypt", &Cipher::apply<BOTAN_CIPHER_INIT_FLAG_DECRYPT>);

    nb::class_<ZstdCodec>(m, "ZstdCodec")
        .def(nb::init<>())
        .def("compress", [](ZstdCodec& ctx, nb::handle raw,
                            int level) { return bytes(ctx.compress(Buffer(raw).view(), level)); })
        .def("decompress",
             [](ZstdCodec& ctx, nb::handle frame, std::size_t limit) {
                 return bytes(ctx.decompress(Buffer(frame).view(), limit));
             })
        .def_static("frame_size", [](nb::handle frame) -> int64_t {
            auto size = ZstdCodec::frame_size(Buffer(frame).view());
            if (size == ZSTD_CONTENTSIZE_UNKNOWN)
                return -1;
            require(size <= INT64_MAX, "invalid zstd frame size");
            return static_cast<int64_t>(size);
        });
}
