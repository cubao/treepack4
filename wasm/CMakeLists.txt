cmake_minimum_required(VERSION 3.18)
project(treepack4_wasm LANGUAGES C CXX)
if(NOT EMSCRIPTEN)
    message(FATAL_ERROR "Configure with emcmake cmake -S wasm -B build/wasm")
endif()
if(NOT EXISTS "${JSON_INCLUDE}/nlohmann/json.hpp")
    message(FATAL_ERROR "Pass the nlohmann_json include directory as JSON_INCLUDE")
endif()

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

set(CORE "${CMAKE_CURRENT_SOURCE_DIR}/../cpp")
add_executable(treepack4 bindings.cpp ${CORE}/index.cpp ${CORE}/decode.cpp ${CORE}/encode.cpp
                         ${CORE}/format.cpp ${CORE}/metadata.cpp)
target_compile_features(treepack4 PRIVATE cxx_std_17)
target_include_directories(treepack4 PRIVATE "${CORE}" "${zstd_SOURCE_DIR}/lib")
target_include_directories(treepack4 SYSTEM PRIVATE "${JSON_INCLUDE}")
target_link_libraries(treepack4 PRIVATE libzstd_static)
target_compile_options(treepack4 PRIVATE -fexceptions -Wall -Wextra -Wpedantic)
target_link_options(
    treepack4
    PRIVATE
    -lembind
    -fexceptions
    -sMODULARIZE=1
    -sEXPORT_ES6=1
    -sEXPORT_NAME=createTreePack
    -sENVIRONMENT=web,worker,node
    -sFILESYSTEM=0
    -sSTACK_SIZE=4194304
    -sALLOW_MEMORY_GROWTH=1
    -sABORTING_MALLOC=0)
set_target_properties(treepack4 PROPERTIES SUFFIX ".mjs")
configure_file("${zstd_SOURCE_DIR}/LICENSE" zstd-license.txt COPYONLY)
