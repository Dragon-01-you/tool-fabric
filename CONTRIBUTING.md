# Contributing to Tool Fabric

Thank you for your interest in contributing to Tool Fabric! 🎉

## 📋 Table of Contents

- [Code of Conduct](#code-of-conduct)
- [How to Contribute](#how-to-contribute)
- [Development Setup](#development-setup)
- [Pull Request Process](#pull-request-process)
- [Reporting Issues](#reporting-issues)
- [Style Guide](#style-guide)

## Code of Conduct

This project and everyone participating in it is governed by our [Code of Conduct](CODE_OF_CONDUCT.md). By participating, you are expected to uphold this code.

## How to Contribute

### Types of Contributions

1. **Report Bugs** - File an issue describing the bug
2. **Suggest Features** - Open an issue with your suggestion
3. **Write Code** - Submit a pull request
4. **Improve Documentation** - Help us improve docs
5. **Write Tests** - Help us improve test coverage

### Before You Start

1. Check existing [issues](https://github.com/YOUR_USERNAME/tool-fabric/issues) to avoid duplicates
2. For large changes, open an issue first to discuss
3. Fork the repository

## Development Setup

### Prerequisites

- Node.js 18+
- npm or yarn

### Setup Steps

```bash
# 1. Fork and clone
git clone https://github.com/YOUR_USERNAME/tool-fabric.git
cd tool-fabric

# 2. Install dependencies
npm install

# 3. Run tests
npm test

# 4. Run linter
npm run lint
```

### Available Scripts

```bash
npm test              # Run tests
npm run test:all      # Run all tests
npm run test:coverage # Run tests with coverage
npm run lint          # Run linter
npm run example:basic # Run basic example
```

## Pull Request Process

### 1. Create a Branch

```bash
git checkout -b feature/your-feature-name
# or
git checkout -b fix/your-bug-fix
```

### 2. Make Your Changes

- Write clean, readable code
- Add tests for new features
- Update documentation if needed
- Follow the style guide

### 3. Test Your Changes

```bash
npm test
npm run lint
```

### 4. Commit Your Changes

Use conventional commits:

```bash
git commit -m "feat: add new feature"
git commit -m "fix: resolve bug"
git commit -m "docs: update documentation"
git commit -m "test: add tests"
```

### 5. Push and Create PR

```bash
git push origin feature/your-feature-name
```

Then create a Pull Request on GitHub.

## Reporting Issues

### Bug Reports

When filing an issue, include:

1. **Description** - Clear description of the bug
2. **Steps to Reproduce** - Step-by-step instructions
3. **Expected Behavior** - What you expected
4. **Actual Behavior** - What actually happened
5. **Environment** - Node.js version, OS, etc.

### Feature Requests

When suggesting a feature:

1. **Description** - Clear description of the feature
2. **Use Case** - Why is this feature needed?
3. **Proposed Solution** - How should it work?
4. **Alternatives** - Any alternatives considered?

## Style Guide

### JavaScript

- Use ES Modules (import/export)
- Use `const` and `let`, avoid `var`
- Use descriptive variable names
- Add JSDoc comments for public APIs
- Keep functions small and focused

### Testing

- Write tests for all new features
- Aim for >80% code coverage
- Use descriptive test names
- Test both success and error cases

### Documentation

- Update README.md for new features
- Add JSDoc comments
- Include usage examples
- Keep documentation up-to-date

## Questions?

Feel free to open an issue or reach out to the maintainers.

Thank you for contributing! 🙏