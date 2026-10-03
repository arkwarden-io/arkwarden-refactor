moved {
  from = google_storage_bucket.data
  to   = module.data.google_storage_bucket.this
}

moved {
  from = google_storage_bucket_iam_member.data_reader
  to   = module.data.google_storage_bucket_iam_member.reader
}
