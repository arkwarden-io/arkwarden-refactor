resource "google_storage_bucket" "env" {
  count                       = 2
  name                        = "acme-env-${count.index}"
  location                    = "EU"
  uniform_bucket_level_access = true
}
