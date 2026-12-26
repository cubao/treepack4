# Set VENV to keep development tools separate from a system Python.
VENV ?= .venv
PYTHON ?= $(VENV)/bin/python
PYTHON_VERSION ?= 3.12
UV ?= uv
DIST_DIR ?= dist
NUM_JOBS ?= 4
export CMAKE_BUILD_PARALLEL_LEVEL := $(NUM_JOBS)

.PHONY: help lint lint_install build test package install
help:
	@echo "make lint_install  install pre-commit and the Git hook"
	@echo "make lint          check all tracked files"
	@echo "make build         install an editable build with test dependencies"
	@echo "make test          run the Python suite"
	@echo "make package       build a source archive and a wheel"
	@echo "make install       install a regular build of this checkout"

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

install: $(PYTHON)
	$(UV) pip install --python "$(PYTHON)" --reinstall-package treepack4 .
