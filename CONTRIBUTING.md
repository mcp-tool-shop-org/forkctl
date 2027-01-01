# Contributing to `@mcptoolshop/forkctl`

Thank you for contributing to `@mcptoolshop/forkctl`!

## Development Setup

1. Clone the repository and install dependencies using the committed lockfile (Node >= 22 required; CI runs on Node 22):

   ```bash
   npm ci
   ```

2. Run the verification suite (TypeScript typecheck, Vitest unit/integration and `fast-check` property-based fuzz tests, and build):

   ```bash
   npm run typecheck
   npm run typecheck:tests
   npm run lint
   npm test
   npm run build
   ```

   For the package verification steps alone, run the combined command below. CI also runs the test type check and lint commands above.

   ```bash
   npm run verify
   ```

3. Verify dependencies, architecture boundaries, and tarball packaging:

   ```bash
   npm audit --audit-level=high
   npx --yes @dogfood-lab/atlas@1.28.0 check
   npm pack --dry-run
   ```

## Pull Request Guidelines

- Keep changes focused and ensure `npm run verify` passes with zero errors or warnings.
- All tool inputs must be validated through Zod schemas and return structured `ToolResult` payloads without leaking stack traces or tokens.
- Add or update unit and `fast-check` property-based fuzz tests in `tests/` for any new or modified behavior.
- If you add, remove, or reorganize modules across repository boundaries, update `atlas/boundaries.yaml` if needed and check with `npx --yes @dogfood-lab/atlas@1.28.0 check`.
- Never commit secrets, tokens, credentials, local machine paths, or personal information.
- Do not open security vulnerability reports as public issues; see [SECURITY.md](SECURITY.md) for private reporting.
