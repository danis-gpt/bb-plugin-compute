# Security policy

## Reporting

Use [GitHub private reporting](https://github.com/danis-gpt/bb-plugin-compute/security/advisories/new) for confidential reports. Include the plugin version, BB version, operating system and a description of the impact. Redact private addresses and identifiers. Keep credentials, installer commands, environment files and private data out of reports and public issues.

## Verify a release

Starting with **v0.1.2**, the maintainer signs each annotated version tag using a project-specific SSH signing key. The signed message contains the SHA-256 digest and name of the ZIP. A release from this series must also have the **Immutable** label on GitHub.

Use a trusted clone to check the signing key. The initial release key fingerprint is `SHA256:L2dWl8YJmfAlvx6ISAjVkORmEDBSttA3nxUAFX6rpds`. A copy of the public key is in `.github/security/allowed_signers`. Preserve a trusted copy separately. Validate any replacement through an independent channel before trusting it. Only public verification material belongs in Git.

```bash
git fetch origin tag v0.1.2
git -c gpg.format=ssh -c gpg.ssh.allowedSignersFile="$PWD/.github/security/allowed_signers" verify-tag v0.1.2
git for-each-ref --format='%(contents:body)' refs/tags/v0.1.2
sha256sum bb-compute-0.1.2.zip
```

Check that the last command prints the same digest and filename as the signed message. GitHub's automatic source archives have different contents. The release ZIP is the file covered by the signature.

For a read-only check of all published versions, fetch all tags in a trusted checkout and run `python3 .github/security/guard.py published`. The original release predates signed tags. Its commit and ZIP checksum are pinned separately in `.github/security/policy.json`.

## Maintenance

CI checks the Git history and built ZIP for credentials. It also checks the archive file list and public release digests. The scheduled run repeats these checks daily. CodeQL and Dependabot operate separately on GitHub.

The host application is installed independently from the plugin. CI compares advisories in supported public BB packages with a dated review of the upstream dependencies on 2026-12-30. Both BB 0.52.0 and 0.52.1 bundle npm 11.21.2 with tar 7.5.22. The review added 11 tar advisories (7 moderate and 4 low) to the previous 29 upstream findings. These issues remain open in the reviewed BB distributions. Known upstream advisories remain visible as warnings. New or reclassified advisories and any critical finding fail the check. A passing check does not certify the BB runtime. Review the BB distribution and its bundled npm before deployment. Keep the host and service account isolated, restrict plugin installation to trusted sources and keep backups private.

## Выпуски и сообщения о безопасности

Сообщайте о проблемах через [закрытую форму GitHub](https://github.com/danis-gpt/bb-plugin-compute/security/advisories/new). Перед установкой проверьте подпись тега командами выше. Сопоставьте отпечаток ключа с доверенной копией. Хеш ZIP должен совпасть со строкой SHA256 в подписанном сообщении тега. У новых выпусков на GitHub должна быть отметка Immutable. Не публикуйте команды регистрации, содержимое базы и ключи.
