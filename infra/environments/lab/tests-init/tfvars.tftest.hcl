# Not in tests/ on purpose: it only passes when given a tfvars file (tests/unit/init-terraform.test.ts runs it with
# -test-directory=tests-init -var-file=<tfvars written by ./init.sh>).

mock_provider "aws" {}
mock_provider "archive" {}

run "tfvars_written_by_init_are_accepted" {
  command = plan
}
