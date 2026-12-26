# Contributing to cheapkb

Thanks for helping improve CheapKB.

## Getting Started

1. Fork and clone the repository.
2. Create a focused branch.
3. Make and test your changes.
4. Submit a pull request.

## Development Setup

Prerequisites: [Bun](https://bun.sh), Node.js 22.18 or later, [Rust](https://rustup.rs), [cargo-lambda](https://www.cargo-lambda.info), AWS credentials, and [elan](https://github.com/leanprover/elan) for the Lean proofs.

1. Install dependencies:

   ```bash
   bun install
   bun install --cwd web
   ```

2. Copy `.env.example` to `.env` and configure it.

3. Start the development environment:

   ```bash
   bunx sst dev
   ```

## Pull Request Process

1. Update user-facing documentation when product behavior or usage changes.
2. Run the checks documented in the README.
3. Keep the pull request focused and use clear commit messages.

## Reporting Issues

- Use the GitHub issue tracker
- Include steps to reproduce the issue
- Include relevant errors without secrets or personal data

## License

By contributing, you agree that your contributions will be licensed under the MIT License.
