moved {
  from = google_storage_bucket.data
  to   = module.data.google_storage_bucket.this
}
