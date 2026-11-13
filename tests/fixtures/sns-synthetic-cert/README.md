# Public test-only certificate

This certificate and its deliberately published private key are synthetic test fixtures. They are not trusted by AWS, are not secrets, and must never be used for production signing, TLS, authentication, or encryption. Tests inject this certificate as the SNS certificate response; they do not contact AWS.
