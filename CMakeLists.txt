cmake_minimum_required(VERSION 3.18)
project(treepack4 LANGUAGES CXX)
find_package(Python 3.9 REQUIRED COMPONENTS Interpreter Development.Module)
find_package(nanobind CONFIG REQUIRED)
execute_process(
    COMMAND "${Python_EXECUTABLE}" -c "import nlohmann_json; print(nlohmann_json.get_include())"
    OUTPUT_VARIABLE JSON_INCLUDE
    OUTPUT_STRIP_TRAILING_WHITESPACE
    RESULT_VARIABLE JSON_STATUS)
if(NOT JSON_STATUS EQUAL 0)
    message(FATAL_ERROR "Install nlohmann_json in the build environment")
endif()
nanobind_add_module(
    _core
    NOMINSIZE
    cpp/bindings.cpp
    cpp/index.cpp
    cpp/format.cpp
    cpp/metadata.cpp
    cpp/decode.cpp
    cpp/encode.cpp)
target_include_directories(_core SYSTEM PRIVATE "${JSON_INCLUDE}")
target_compile_features(_core PRIVATE cxx_std_17)
if(EMSCRIPTEN)
    include(cmake/pyodide.cmake)
endif()
if(MSVC)
    target_compile_options(_core PRIVATE /permissive- /bigobj /utf-8)
    target_compile_definitions(_core PRIVATE NOMINMAX)
else()
    target_compile_options(_core PRIVATE -Wall -Wextra -Wpedantic)
endif()
install(TARGETS _core LIBRARY DESTINATION treepack4)

install(FILES docs/usage.md DESTINATION treepack4/docs)
install(
    DIRECTORY docs/spec docs/compat
    DESTINATION treepack4/docs
    FILES_MATCHING
    PATTERN "*.md")
