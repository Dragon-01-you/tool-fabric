# Security Policy

## Supported Versions

| Version | Supported          |
| ------- | ------------------ |
| 1.0.x   | ✅ Yes             |
| < 1.0   | ❌ No              |

## Reporting a Vulnerability

We take security vulnerabilities seriously. If you discover a security vulnerability in Tool Fabric, please report it responsibly.

### How to Report

**Please DO NOT open a public GitHub issue for security vulnerabilities.**

Instead, please send an email to: [SECURITY_EMAIL] with the following details:

1. **Description** - Description of the vulnerability
2. **Steps to Reproduce** - Step-by-step instructions
3. **Impact** - Potential impact of the vulnerability
4. **Suggested Fix** - If you have one

### What to Expect

- **Acknowledgment** - We'll acknowledge receipt within 48 hours
- **Assessment** - We'll assess the vulnerability within 1 week
- **Fix** - We'll work on a fix and coordinate disclosure
- **Credit** - We'll credit you in the security advisory (unless you prefer anonymity)

### Scope

The following are in scope for security reports:

- **Remote Code Execution** - Via tool execution
- **Path Traversal** - In file operations
- **Injection Attacks** - In CLI command execution
- **Authentication Bypass** - In registry operations
- **Data Exposure** - Of sensitive information

### Out of Scope

- **Denial of Service** - Via large inputs
- **Social Engineering** - Phishing, etc.
- **Physical Attacks** - Physical access to systems

## Security Best Practices

When using Tool Fabric:

1. **Validate Inputs** - Always validate tool inputs
2. **Use Allow Lists** - Restrict CLI commands with `allowedCommands`
3. **Limit Permissions** - Use minimal required permissions
4. **Keep Updated** - Use the latest version
5. **Monitor Usage** - Review tool execution logs

## CLI Security

Tool Fabric includes CLI security features:

```javascript
import { Connector } from 'tool-fabric';

const connector = new Connector({
  allowedCommands: ['git', 'ls', 'curl'],
  deniedCommands: ['rm', 'sudo'],
  warnShellMode: true
});
```

## Contact

For security concerns: [SECURITY_EMAIL]

For general questions: Open a GitHub issue

## Acknowledgments

We thank all security researchers who responsibly disclose vulnerabilities.