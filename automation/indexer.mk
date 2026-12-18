include automation/setup/dotenv.mk
include automation/setup/node.mk

.PHONY: all setup install-deps get-delegators get-forwarders clean
CHAIN_ID ?= 1

# Define the default target
.DEFAULT_GOAL := all

all: setup install-deps get-delegators

setup: setup-node

get-delegators: setup install-deps
	@$(PNPM) tsx script/indexer/delegators.ts "$(CHAIN_ID)"

get-forwarders: setup install-deps
	@echo "Running Votium forwarders indexing..."
	@$(PNPM) tsx script/indexer/forwarders.ts

clean:
	@echo "Cleaning up local files..."
	@rm -rf node_modules
	@$(MAKE) -f automation/setup/node.mk clean-node
