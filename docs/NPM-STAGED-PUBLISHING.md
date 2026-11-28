# npm releases: manual staging and Trusted Publishing

Package: `reveal-peerjs` · GitHub: `fkr-0/reveal-peerjs-plugin`

## Verified first release

`reveal-peerjs@1.5.0` was staged by CI and then approved by the maintainer
on 2026-11-28. The npm registry lists `latest = 1.5.0`, no staged
versions remain, and the published SHASUM matches the reviewed candidate:
`0baac87b1e8ddd97e69b64f24466842fcbf56f38`.

The first-publish bootstrap used a temporary granular npm token in the
`NPM_STAGE_TOKEN` GitHub secret. Do not re-use it for direct publishing.

## Future releases: GitHub OIDC without npm tokens

The new `.github/workflows/npm-publish.yml` is a manually dispatched,
two-job release workflow:

1. The unprivileged build job checks out a reviewed immutable release tag,
   installs locked dependencies, checks and builds, verifies archive metadata
   and checksums, then runs the Chromium acceptance suite.
2. The publish job downloads only the verified artifact and waits for a
   required GitHub Environment approval in `npm-publish`.
3. After approval, that job obtains a short-lived npm credential through
   GitHub Actions OIDC (`id-token: write`) and runs `npm publish`. No
   long-lived npm token is supplied or needed.

### One-time npm Trusted Publisher registration

**Do this immediately before the NEXT real release, not months in advance.**
npm expires a newly registered Trusted Publisher if it has not successfully
published within **two days**. The workflow and GitHub Environment can be
prepared now; no artificial version bump is needed.

On https://www.npmjs.com/package/reveal-peerjs under Settings →
Trusted publishing, add a **GitHub Actions** publisher:

| Field | Value |
|---|---|
| GitHub user | `fkr-0` |
| Repository | `reveal-peerjs-plugin` |
| Workflow file | `npm-publish.yml` |
| Environment | `npm-publish` |
| Allowed action | **npm publish** |

The exact workflow filename and environment must match. New trusted
publishers permit `npm stage publish` by default; explicitly enable
`npm publish` for direct releases. npm account 2FA is required for this
one-time account-management operation. A physical FIDO key is not required
when the registered WebAuthn passkey works.

### Release checklist

1. Review changes, tests, changelog and version; create a new annotated tag.
2. Ensure the npm Trusted Publisher is registered with **npm publish** access.
3. GitHub → Actions → **Publish npm Release** → Run workflow on `main` with
   `release_tag = vX.Y.Z`.
4. Wait for the checked build and browser tests, then approve the deployment
   in GitHub's `npm-publish` environment.
5. Verify `npm view reveal-peerjs@X.Y.Z version`, the public tarball and
   its checksum.
6. **After the first successful OIDC publication**, delete the old
   `NPM_STAGE_TOKEN` GitHub secret and revoke the bootstrap token on npm.

Do **not** run this workflow with `v1.5.0`: that version is already published.
The workflow does not run on tag pushes; it requires a deliberate manual
dispatch. Keep the GitHub environment's required reviewer enabled.

## Legacy staged workflow

`.github/workflows/npm-stage.yml` remains as the historical first-release
path; it uses `NPM_STAGE_TOKEN` and requires a second explicit approval
on npmjs.com. A staged version is not installable until approved. Tokens that
bypass 2FA cannot approve it. Do not run the legacy workflow for new direct
OIDC releases.

npm disabled **new TOTP 2FA enrollments** in 2025; do not follow outdated
instructions that ask new maintainers to add an authenticator-app code.

## Release safety

- `scripts/release-artifacts.mjs` checks that the package version matches
  `RELEASE_EXPECT_TAG` and emits the checked archive.
- A tag/version cannot be published twice.
- Public PeerServer/NAT/TURN interoperability is a separate acceptance concern.
- The build job has no OIDC scope. The publish job gets only a verified
  artifact and does not checkout or run repository source code.

References:

- https://docs.npmjs.com/trusted-publishers/
- https://docs.npmjs.com/staged-publishing/
- https://github.blog/changelog/2025-09-29-strengthening-npm-security-important-changes-to-authentication-and-token-management/
