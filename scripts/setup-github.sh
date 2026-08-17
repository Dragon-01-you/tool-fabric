#!/bin/bash

# Tool Fabric - GitHub Setup Script
# This script helps you set up the GitHub repository

set -e

echo "🚀 Tool Fabric - GitHub Setup"
echo "=============================="
echo ""

# Check if git is installed
if ! command -v git &> /dev/null; then
    echo "❌ Git is not installed. Please install Git first."
    exit 1
fi

# Check if in tool-fabric directory
if [ ! -f "package.json" ]; then
    echo "❌ Please run this script from the tool-fabric directory."
    exit 1
fi

# Get GitHub username
read -p "Enter your GitHub username: " GITHUB_USERNAME

if [ -z "$GITHUB_USERNAME" ]; then
    echo "❌ GitHub username is required."
    exit 1
fi

echo ""
echo "📦 Setting up Git repository..."

# Initialize git if not already
if [ ! -d ".git" ]; then
    git init
    echo "✅ Git repository initialized."
else
    echo "✅ Git repository already exists."
fi

# Add all files
git add .
echo "✅ Files staged."

# Create initial commit
git commit -m "v1.0.0 - Smart Connectivity Release

Features:
- Universal tool adapter layer for AI agents
- Connect any tool with one line of code
- 60%+ token savings
- MCP, OpenAPI, CLI support
- Smart routing and discovery
- Tool marketplace prototype

Tests: 324 passing, 93.9% coverage
License: MIT"

echo "✅ Initial commit created."

# Add remote
REMOTE_URL="https://github.com/${GITHUB_USERNAME}/tool-fabric.git"
git remote add origin "$REMOTE_URL" 2>/dev/null || git remote set-url origin "$REMOTE_URL"
echo "✅ Remote added: $REMOTE_URL"

echo ""
echo "🎉 Setup complete!"
echo ""
echo "Next steps:"
echo "1. Create a new repository on GitHub:"
echo "   https://github.com/new"
echo ""
echo "   Repository name: tool-fabric"
echo "   Description: Universal tool adapter layer for AI agents - connect any tool with one line of code"
echo "   Public/Private: Your choice"
echo "   DO NOT initialize with README, .gitignore, or license"
echo ""
echo "2. Push to GitHub:"
echo "   git push -u origin main"
echo ""
echo "3. Publish to npm:"
echo "   npm login"
echo "   npm publish"
echo ""
echo "4. Create a GitHub release:"
echo "   - Go to https://github.com/${GITHUB_USERNAME}/tool-fabric/releases"
echo "   - Click 'Create a new release'"
echo "   - Tag: v1.0.0"
echo "   - Title: v1.0.0 - Smart Connectivity Release"
echo "   - Description: Copy from RELEASE-NOTES.md"
echo ""
echo "📚 Documentation:"
echo "   - README.md: Project documentation"
echo "   - CONTRIBUTING.md: How to contribute"
echo "   - CHANGELOG.md: Version history"
echo "   - SEO-OPTIMIZATION.md: SEO guide"
echo ""
echo "🔗 Useful links:"
echo "   - GitHub: https://github.com/${GITHUB_USERNAME}/tool-fabric"
echo "   - npm: https://www.npmjs.com/package/tool-fabric"
echo "   - Issues: https://github.com/${GITHUB_USERNAME}/tool-fabric/issues"
echo ""
echo "Good luck! 🚀"