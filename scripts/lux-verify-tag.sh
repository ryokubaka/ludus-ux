#!/usr/bin/env bash
# Verify a release tag in a keyring that contains only LUX_UPGRADE_TRUSTED_KEY.
# Sourced by scripts/upgrade.sh. Without a pinned key the check is skipped.
#
# On success LUX_VERIFIED_COMMIT holds the commit named inside the signed text.
# Check that out, not the tag name: the name can move or be shared by a branch.
# gpg runs here directly, because `git verify-tag` takes its verifier program
# and SSH signer list from the repository's own config.
LUX_VERIFIED_COMMIT=""
lux_verify_signed_tag() {
  local target="$1" home oid status commit type name
  LUX_VERIFIED_COMMIT=""
  if [[ -z "${LUX_UPGRADE_TRUSTED_KEY:-}" ]]; then
    if [[ -n "${LUX_UPGRADE_TRUSTED_FPR:-}" ]]; then
      echo "Error: LUX_UPGRADE_TRUSTED_FPR needs LUX_UPGRADE_TRUSTED_KEY." >&2
      return 1
    fi
    return 0
  fi
  if [[ ! -f "$LUX_UPGRADE_TRUSTED_KEY" ]]; then
    echo "Error: LUX_UPGRADE_TRUSTED_KEY must be a public key file." >&2
    return 1
  fi
  if [[ -n "${LUX_UPGRADE_TRUSTED_FPR:-}" && ! "${LUX_UPGRADE_TRUSTED_FPR}" =~ ^[A-Fa-f0-9]{40}([A-Fa-f0-9]{24})?$ ]]; then
    echo "Error: LUX_UPGRADE_TRUSTED_FPR must be a hex fingerprint." >&2
    return 1
  fi
  if ! oid="$(lux_as_owner git rev-parse --verify --quiet "refs/tags/$target")" ||
    [[ "$(lux_as_owner git cat-file -t "$oid" 2>/dev/null)" != "tag" ]]; then
    echo "Error: tag '$target' failed signature verification: it is not a signed tag." >&2
    return 1
  fi
  home="$(mktemp -d)"
  chmod 700 "$home" || {
    rm -rf "$home"
    echo "Error: could not prepare a keyring." >&2
    return 1
  }
  if ! GNUPGHOME="$home" gpg --batch --quiet --import "$LUX_UPGRADE_TRUSTED_KEY"; then
    rm -rf "$home"
    echo "Error: could not import LUX_UPGRADE_TRUSTED_KEY." >&2
    return 1
  fi
  if ! lux_as_owner git cat-file tag "$oid" > "$home/tag" ||
    ! LC_ALL=C sed '/^-----BEGIN PGP SIGNATURE-----/,$d' "$home/tag" > "$home/payload" ||
    ! LC_ALL=C sed -n '/^-----BEGIN PGP SIGNATURE-----/,$p' "$home/tag" > "$home/payload.asc" ||
    ! status="$(GNUPGHOME="$home" gpg --batch --status-fd 1 --verify "$home/payload.asc" "$home/payload" 2>/dev/null)" ||
    ! grep -q '^\[GNUPG:\] GOODSIG ' <<<"$status" ||
    ! grep -q '^\[GNUPG:\] VALIDSIG ' <<<"$status"; then
    rm -rf "$home"
    echo "Error: tag '$target' failed signature verification." >&2
    return 1
  fi
  commit="$(sed -n '1s/^object //p' "$home/payload")"
  type="$(sed -n '2s/^type //p' "$home/payload")"
  name="$(sed -n '3s/^tag //p' "$home/payload")"
  rm -rf "$home"
  if [[ -n "${LUX_UPGRADE_TRUSTED_FPR:-}" ]] &&
    ! grep -Eiq "^\[GNUPG:\] VALIDSIG .* ${LUX_UPGRADE_TRUSTED_FPR}\$" <<<"$status"; then
    echo "Error: tag '$target' is not signed by ${LUX_UPGRADE_TRUSTED_FPR}." >&2
    return 1
  fi
  # An older signed tag copied to a new name still has a good signature.
  if [[ "$name" != "$target" || "$type" != "commit" || ! "$commit" =~ ^[0-9a-f]{40}([0-9a-f]{24})?$ ]]; then
    echo "Error: the signature on tag '$target' is for something else ('$name')." >&2
    return 1
  fi
  # shellcheck disable=SC2034 # read by upgrade.sh
  LUX_VERIFIED_COMMIT="$commit"
}
