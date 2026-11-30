# Installation

Build the release artifact in a clean Linux container. Do not install a Rust
toolchain into the OpenClaw runtime account. The build image contains the
Clang and Linux headers required by LiveKit's native WebRTC archive.

```sh
cd services/matrix-rtc-media
docker build --pull=false -f Containerfile.build \
  -t openclaw-matrix-rtc-builder:local .
docker run --rm -v "$PWD:/src" \
  openclaw-matrix-rtc-builder:local cargo test --locked
docker run --rm -v "$PWD:/src" \
  openclaw-matrix-rtc-builder:local cargo build --locked --release
```

`Cargo.lock` is mandatory and pins the complete LiveKit/WebRTC graph. The
LiveKit source is also fixed to its upstream release commit because its older
crates permit semver combinations that no longer compile together. Do not
refresh either pin as part of a deployment; update them in a reviewed change
with a clean build and call test.

Copy only the resulting binary into a root-owned release directory such as
`/srv/openclaw/releases/<commit>/libexec/`; select it through the same atomic
release pointer used by OpenClaw. The binary may run as the unprivileged
OpenClaw service account and needs no supplemental group or network privilege.

The parent Matrix plugin must create a private runtime directory and unique
control-socket path for every call. It must remove stale paths before launch,
wait for the `ready` event, send the `start` envelope over the socket, and kill
the bridge if identity policy, MatrixRTC membership, E2EE, or transport health
fails. Replace the bridge and OpenClaw transport in one atomic,
rollback-protected cutover because stdin framing and the `clear_output`
acknowledgement form one versioned contract.

## Release dependency acceptance

Before selecting a composite OpenClaw release, its installation preflight must
verify the configured bridge executable in that candidate, not the previous
release or the build workspace. Record its checksum and build provenance, check
executable access as the runtime user, and verify its native library closure.
An offline startup handshake must advertise the capabilities expected by the
matching Matrix transport. Stop and join the probe without sending a `start`
envelope or connecting to a real call. A missing artifact or incompatible
handshake rejects the candidate before changing the release pointer.

Encrypted Matrix attachments also require the native attachment implementation
from the installed `@matrix-org/matrix-sdk-crypto-nodejs` package. Successful
Matrix message synchronization or the presence of its package manifest does
not prove that this binding is installed. Prepare the platform binding during
installation from the exact package version and verified artifact provenance;
do not reuse a different version's binary or make release directories writable
to let the runtime download it.

The same preflight must exercise an in-memory synthetic attachment
encryption/decryption round trip through the candidate's actual package
resolution, as the runtime user, with network access disabled and package
directories read-only. This checks the lazy native loader without reading user
media, contacting a model, or modifying Matrix crypto state. Keep these checks
in the existing installation/preflight workflow, with candidate-bound results;
do not introduce a second runtime dependency manager. Gateway health alone is
not speech acceptance. Retain the validated rollback until the real encrypted
voice-message and call tests pass.

Keep negative fixtures for absent helper/binding files and mismatched artifact
versions or checksums alongside this preflight. They must reject the candidate
without changing a live release. A probe that succeeds only after downloading
a dependency, writing into a package, or resolving the previous release is not
a valid acceptance result.

A release is not accepted until a real encrypted Element X call proves
bidirectional audio, Barge-in, teardown, and rejection of a third participant.
For the paced reversible-gate implementation, additionally verify false
candidate -> duck -> pause -> empty transcript -> resume with a known spoken
sequence: no skipped or repeated words. Repeat under CPU/scheduler load and
measure audible pause/resume latency. Keep the 1,000 ms native source queue setting;
unit fake-sink tests verify ownership and ordering but cannot prove native
playout continuity or bound remote latency. No dependency pin change is part
of this implementation.
