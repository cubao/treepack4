# Set VENV to keep development tools separate from a system Python.
VENV ?= .venv
PYTHON ?= $(VENV)/bin/python
PYTHON_VERSION ?= 3.12
UV ?= uv
DIST_DIR ?= dist
NUM_JOBS ?= 4
MANYLINUX2014_ONLY ?= false
export CMAKE_BUILD_PARALLEL_LEVEL := $(NUM_JOBS)

.PHONY: help lint lint_install build test package install
help:
	@echo "make lint_install  install pre-commit and the Git hook"
	@echo "make lint          check all tracked files"
	@echo "make build         install an editable build with test dependencies"
	@echo "make test          run the Python suite"
	@echo "make package       build a source archive and a wheel"
	@echo "make pyodide       build and test the Pyodide wheels"
	@echo "make install       install a regular build of this checkout"
	@echo "make wasm          compile the shared C++ core with Emscripten"
	@echo "make npm           build both npm packages and type declarations"
	@echo "make npm-test      run the Node suite and Python interop tests"
	@echo "make viewer        build the static viewer in build/demo/"
	@echo "make viewer-dev    launch the viewer on localhost"
	@echo "make viewer-test   exercise the built viewer in Chromium"
	@echo "make npm-pack      pack and install-test both tarballs"
	@echo "make npm-dry-run   preflight both unpublished versions without uploading"
	@echo "make npm-publish   publish both packages locally using your npm login"
	@echo "make release_to_pypi  publish Python distributions from dev via GitHub Actions"
	@echo "make release_to_npm   publish both npm packages from dev via GitHub Actions"

$(PYTHON):
	$(UV) venv --python "$(PYTHON_VERSION)" "$(VENV)"

.PHONY: lint_tools
lint_tools: $(PYTHON)
	$(UV) pip install --python "$(PYTHON)" pre-commit

lint_install: lint_tools
	"$(PYTHON)" -m pre_commit install --install-hooks

lint: lint_tools
	"$(PYTHON)" -m pre_commit run --all-files

build: $(PYTHON)
	$(UV) pip install --python "$(PYTHON)" -e ".[test]"

test: build
	"$(PYTHON)" -m pytest -q

package: $(PYTHON)
	$(UV) build --python "$(PYTHON)" --out-dir "$(DIST_DIR)" --no-create-gitignore

.PHONY: pyodide
pyodide:
	$(UV) tool run --python 3.12 --from cibuildwheel==4.4.0 cibuildwheel --platform pyodide --output-dir "$(DIST_DIR)"

install: $(PYTHON)
	$(UV) pip install --python "$(PYTHON)" --reinstall-package treepack4 .

.PHONY: release_to_pypi release_to_npm
release_to_pypi:
	gh workflow run wheels.yml --repo cubao/treepack4 --ref dev -f publish=true \
		-f manylinux2014_only="$(MANYLINUX2014_ONLY)"

release_to_npm:
	gh workflow run npm.yml --repo cubao/treepack4 --ref dev -f publish=true

# The native/Python targets above don't need Node or Emscripten. The JS build
# uses the same nlohmann/json headers and an independently pinned zstd source.
EMCMAKE ?= emcmake
CMAKE ?= cmake
WASM_FLAGS ?=
NPM_REGISTRY ?= https://registry.npmjs.org/
NPM_DIST ?= $(DIST_DIR)/npm
NPM_FLAGS = --registry="$(NPM_REGISTRY)" --no-audit --no-fund --ignore-scripts
# npm can parse a relative path with one slash as a GitHub owner/repo pair.
CORE_TGZ = $(abspath $(NPM_DIST))/cubao-treepack4-$(shell node -p "require('./npm/package.json').version").tgz
VIEWER_TGZ = $(abspath $(NPM_DIST))/cubao-treepack4-viewer-$(shell node -p "require('./viewer/package.json').version").tgz
NOTSHAPELY_TARBALL ?=

.PHONY: wasm npm-deps npm npm-test npm-lint npm-pack npm-dry-run npm-publish viewer viewer-dev viewer-test
wasm: $(PYTHON)
	$(UV) pip install --python "$(PYTHON)" "nlohmann_json>=3.11.3,<4"
	$(EMCMAKE) $(CMAKE) -S wasm -B build/wasm -G Ninja -DCMAKE_BUILD_TYPE=Release \
		-DJSON_INCLUDE="$$("$(PYTHON)" -c 'import nlohmann_json; print(nlohmann_json.get_include())')" $(WASM_FLAGS)
	$(CMAKE) --build build/wasm --target treepack4

node_modules/.treepack4-deps: package-lock.json package.json npm/package.json viewer/package.json
	npm ci $(NPM_FLAGS)
	touch "$@"

npm-deps: node_modules/.treepack4-deps
ifneq ($(strip $(NOTSHAPELY_TARBALL)),)
	npm install $(NPM_FLAGS) --no-save "$(abspath $(NOTSHAPELY_TARBALL))"
endif

npm: wasm npm-deps
	npm run build

npm-lint: npm-deps
	npm run lint

npm-test: npm build
	npm test
	"$(PYTHON)" web-tests/interop.py

viewer: npm
	npm run demo:build

viewer-dev: npm
	npm run demo

viewer-test: viewer build
	"$(PYTHON)" web-tests/browser.py $(if $(wildcard node_modules/@cubao/notshapely/package.json),--geobuf)

npm-pack: npm
	mkdir -p "$(NPM_DIST)"
	npm pack -w @cubao/treepack4 -w @cubao/treepack4-viewer --ignore-scripts --pack-destination "$(abspath $(NPM_DIST))"
	NPM_CONFIG_REGISTRY="$(NPM_REGISTRY)" node web-tests/packages.mjs "$(CORE_TGZ)" "$(VIEWER_TGZ)" "$(NOTSHAPELY_TARBALL)"

npm-dry-run: npm-pack
	npm publish "$(CORE_TGZ)" --dry-run --access public --ignore-scripts --registry="$(NPM_REGISTRY)"
	npm publish "$(VIEWER_TGZ)" --dry-run --access public --ignore-scripts --registry="$(NPM_REGISTRY)"

npm-publish: npm-test npm-dry-run
	npm publish "$(CORE_TGZ)" --access public --ignore-scripts --registry="$(NPM_REGISTRY)"
	npm publish "$(VIEWER_TGZ)" --access public --ignore-scripts --registry="$(NPM_REGISTRY)"
