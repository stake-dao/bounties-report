include automation/setup/dotenv.mk
include automation/setup/node.mk

.PHONY: all setup install-deps run-report run-merkle clean

# Define the default target
.DEFAULT_GOAL := all

all: setup install-deps run-report run-merkle

setup: setup-node

run-report: setup install-deps
	@echo "Generating sdFXS report..."
	@$(PNPM) tsx script/reports/generateReportFrax.ts --input "$${SDFXS_INPUT:?Set SDFXS_INPUT to a reviewed period JSON}"

run-merkle: setup install-deps
	@echo "Running sdFXS universal merkle generation..."
	@$(PNPM) tsx script/sdTkns/generateUniversalMerkleFrax.ts --input "$${SDFXS_INPUT:?Set SDFXS_INPUT to a reviewed period JSON}"

commit-and-push:
	@echo "Committing and pushing changes..."
	@git config --global user.name 'GitHub Action'
	@git config --global user.email 'action@github.com'
	@git add bounties-reports
	@git commit -m "Add sdFXS universal merkle" || true
	@git pull --rebase origin main
	@git push

clean:
	@echo "Cleaning up local files..."
	@rm -rf node_modules
	@$(MAKE) -f automation/setup/node.mk clean-node
