# Pyodide does not consistently ship zstandard, cryptography or OpenSSL.
enable_language(C)
# Apply the same FetchContent timestamp policy to both pinned archives.
include("${CMAKE_CURRENT_LIST_DIR}/zstd.cmake" NO_POLICY_SCOPE)

FetchContent_Declare(
    botan
    URL https://botan.randombit.net/releases/Botan-3.14.1.tar.xz
    URL_HASH SHA256=5b85cba0f014d344eb8e9919aee0a3bdc31e16acb05816410025be9bee1e0930)
FetchContent_MakeAvailable(botan)
file(MAKE_DIRECTORY "${botan_BINARY_DIR}")
execute_process(
    COMMAND
        "${Python_EXECUTABLE}" "${botan_SOURCE_DIR}/configure.py" --cc=emcc --cpu=wasm
        --os=emscripten --minimized-build
        --enable-modules=argon2,chacha20poly1305,sha2_32,hmac,pbkdf2,ffi --amalgamation
        --without-documentation
    WORKING_DIRECTORY "${botan_BINARY_DIR}"
    RESULT_VARIABLE BOTAN_STATUS)
if(NOT BOTAN_STATUS EQUAL 0)
    message(FATAL_ERROR "Cannot configure Botan for Pyodide")
endif()
add_library(botan STATIC "${botan_BINARY_DIR}/botan_all.cpp")
target_compile_features(botan PRIVATE cxx_std_20)
set_target_properties(botan PROPERTIES POSITION_INDEPENDENT_CODE ON)
target_sources(_core PRIVATE cpp/pyodide.cpp)
target_include_directories(_core SYSTEM PRIVATE "${zstd_SOURCE_DIR}/lib"
                                                "${botan_BINARY_DIR}/build/include/public")
target_link_libraries(_core PRIVATE libzstd_static botan)
install(
    FILES "${zstd_SOURCE_DIR}/LICENSE"
    DESTINATION treepack4/licenses
    RENAME zstd.txt)
install(
    FILES "${botan_SOURCE_DIR}/license.txt"
    DESTINATION treepack4/licenses
    RENAME botan.txt)
