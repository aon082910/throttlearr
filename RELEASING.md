# Releasing

1. `npm test` passes and the tree is clean.
2. Bump `version` in `package.json` and add a line to `<Changes>` in the Unraid template (and set `<Date>`).
3. Push to `main`: the `docker-publish` workflow pushes `allornothing/throttlearr:latest`.
4. For a numbered release: `git tag v0.1.0 && git push origin v0.1.0` pushes `:0.1.0`, `:0.1` and `:latest`.
5. Copy the template to `AoN-Unraid-Apps/Throttlearr/throttlearr.xml` and push that repo.
