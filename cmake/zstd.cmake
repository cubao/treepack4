include(FetchContent)
if(POLICY CMP0135)
    cmake_policy(SET CMP0135 NEW)
endif()
set(ZSTD_BUILD_STATIC
    ON
    CACHE BOOL "")
foreach(opt IN ITEMS BUILD_SHARED BUILD_PROGRAMS BUILD_TESTS MULTITHREAD_SUPPORT LEGACY_SUPPORT)
    set(ZSTD_${opt}
        OFF
        CACHE BOOL "")
endforeach()
set(ZSTD_DISABLE_ASM
    ON
    CACHE BOOL "")
FetchContent_Declare(
    zstd
    URL https://codeload.github.com/facebook/zstd/tar.gz/refs/tags/v1.5.7
    URL_HASH SHA256=37d7284556b20954e56e1ca85b80226768902e2edabd3b649e9e72c0c9012ee3
    SOURCE_SUBDIR build/cmake)
FetchContent_MakeAvailable(zstd)
set_property(DIRECTORY "${zstd_SOURCE_DIR}/build/cmake" PROPERTY EXCLUDE_FROM_ALL TRUE)
