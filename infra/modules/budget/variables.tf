variable "name" {
  type = string
}

variable "project" {
  type = string
}

variable "monthly_limit_usd" {
  type = number
}

variable "threshold_percents" {
  type = list(number)
}

variable "alert_emails" {
  type = list(string)
}

variable "filter_by_project_tag" {
  description = "Limit the budget to resources tagged Project=<project>. Requires that tag to be activated as a cost allocation tag."
  type        = bool
}
