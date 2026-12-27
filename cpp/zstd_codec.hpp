#pragma once

#include "core.hpp"
#include <algorithm>
#include <memory>
#include <zstd.h>

namespace tp {
inline std::size_t zcheck(std::size_t result) {
    if (ZSTD_isError(result))
        throw FormatError(ZSTD_getErrorName(result));
    return result;
}
struct ZstdCodec {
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

    static Size frame_size(View prefix) {
        auto size = ZSTD_getFrameContentSize(prefix.data(), prefix.size());
        require(size != ZSTD_CONTENTSIZE_ERROR, "invalid zstd frame header");
        return size;
    }

    Bytes decompress(View frame, std::size_t limit) {
        require(decoder != nullptr, "failed to allocate zstd decoder");
        require(zcheck(ZSTD_findFrameCompressedSize(frame.data(), frame.size())) == frame.size(),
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
            require(output.pos > pos && output.pos < limit, "truncated or oversized zstd frame");
        }
        require(input.pos == input.size, "trailing bytes after zstd frame");
        return result;
    }
};
} // namespace tp
