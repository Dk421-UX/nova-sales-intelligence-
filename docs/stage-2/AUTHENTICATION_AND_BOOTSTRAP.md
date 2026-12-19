# Authentication and administrator bootstrap

Production requires a unique cryptographically random `JWT_SECRET` of at least 32 characters. Set it through the deployment secret manager, never source control. JWT expiration remains configurable with `JWT_EXPIRES_IN`; issued tokens are HS256 and verification permits only HS256.

## Rotation procedure

1. Generate and store a new secret in the deployment secret manager.
2. Deploy all instances with the new secret in one coordinated change.
3. Expect existing application JWTs to be invalidated; notify users and require sign-in.
4. Verify health/readiness and authentication after deploy; retain no old secret in source or logs.

## First administrator

Do not run `seedDatabase` in production. Run a controlled one-time operator script that calls `bootstrapInitialAdmin` with operator-supplied username, email, full name and a 14+ character password, with `ALLOW_ADMIN_BOOTSTRAP=true` only for that execution. It refuses to run if an active administrator already exists. Remove the allow flag immediately afterward. This primitive intentionally does not reset/delete users or passwords.
