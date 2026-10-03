resource "google_storage_bucket" "logs" {
  name                        = var.name
  location                    = "EU"
  uniform_bucket_level_access = true

  versioning {
    enabled = true
  }

  labels = var.labels
}

resource "google_storage_bucket_iam_member" "logs_writer" {
  bucket = google_storage_bucket.logs.name
  role   = "roles/storage.objectCreator"
  member = var.writer
}
