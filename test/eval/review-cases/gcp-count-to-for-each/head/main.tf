resource "google_storage_bucket" "env" {
  for_each                    = toset(["0", "1"])
  name                        = "acme-env-${each.key}"
  location                    = "EU"
  uniform_bucket_level_access = true
}
