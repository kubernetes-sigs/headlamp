---
title: Plugins
sidebar_position: 6
---

# Headlamp Plugins

Plugins are one of the key features of Headlamp, enabling you to customize and extend the Kubernetes web interface to meet your specific needs. The plugin system allows vendors and developers to add functionality without maintaining a fork of the project.

## What Can Plugins Do?

Headlamp plugins can transform your Kubernetes experience by:

- **🎨 Customizing the UI**: Add components to the app bar, sidebar, and resource detail views
- **📊 Creating Dashboards**: Build custom pages with specialized visualizations and metrics
- **🔗 Integrating External Tools**: Connect with monitoring, CI/CD, and other systems
- **⚙️ Adding Business Logic**: Implement organization-specific workflows and automation
- **🎭 Theming & Branding**: Apply custom themes and replace logos to match your brand
- **📈 Enhancing Resource Views**: Add custom sections and actions to Kubernetes resource pages

## Quick Start Guide

New to plugin development? Follow our step-by-step guide:

### 🏗️ [Plugin Architecture](../architecture.md)

Understand how plugins work, where they're loaded from, and how they integrate with Headlamp.

### 📚 [Getting Started With Plugin Development](./getting-started.md)

Complete tutorial from installation to your first working plugin, with practical examples and troubleshooting tips.

### 🛠️ [Building & Shipping Plugins](./building.md)

Learn the development workflow, testing, production builds, and deployment strategies.

### 🔐 [Desktop Command Capabilities](./command-capabilities.md)

Configure product-owned command grants for verified plugins.

### [Desktop Cluster Registration Providers](./cluster-registration-providers.md)

Add capability-protected native credential providers for desktop products.

### 📖 [Common Patterns](./common-patterns.md)

Ready-to-use examples for typical plugin scenarios like dashboards, resource extensions, and external integrations.

### 🎯 [Plugin Functionality Reference](./functionality/index.md)

Comprehensive API documentation covering all available plugin capabilities.

### 🚀 [Publishing Plugins](./publishing.md)

Share your plugins with the community through Artifact Hub.

### 🌍 [Internationalization](./i18n.md)

Add support for multiple languages and locales

### ⚙️ [Plugin Settings Schemas (Experimental / Preview)](./settings.md)

Describe settings once for generated forms, validation, localization, and
preview deployment tooling. Validate schemas and rollout behavior before
production use.

## Ready to Start?

👉 **New to plugins?** Start with our [Getting Started Guide](./getting-started.md)

👉 **Want to see examples?** Check out [Common Patterns](./common-patterns.md)

👉 **Ready to build?** Jump into [Building & Shipping](./building.md)

👉 **Need architectural details?** Read about [Plugin Architecture](../architecture.md)

The Headlamp plugin ecosystem is growing rapidly. Whether you're building internal tools or creating plugins for the community, you're contributing to making Kubernetes more accessible and powerful for everyone!
