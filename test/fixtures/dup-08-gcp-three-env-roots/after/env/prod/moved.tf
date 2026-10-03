moved {
  from = google_storage_bucket.logs
  to   = module.logs.google_storage_bucket.logs
}

moved {
  from = google_storage_bucket_iam_member.logs_writer
  to   = module.logs.google_storage_bucket_iam_member.logs_writer
}
