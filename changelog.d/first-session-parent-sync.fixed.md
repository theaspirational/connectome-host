- Before selecting the first session, the Host retries the parent sync even
  if `DATA_DIR` already exists. If the parent allows traversal but not
  reading, startup can proceed, but the provisioner must make the directory
  entry durable.
