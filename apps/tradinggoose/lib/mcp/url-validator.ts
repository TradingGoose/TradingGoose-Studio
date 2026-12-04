/**
 * URL Validator for MCP Servers
 *
 * Provides SSRF (Server-Side Request Forgery) protection by validating
 * MCP server URLs against common attack patterns and dangerous destinations.
 */

export const MCP_ENV_REFERENCE = /\{\{([^{}]+)\}\}/g

// Blocked IPv4 ranges
const PRIVATE_IP_RANGES = [
  /^127\./, // Loopback (127.0.0.0/8)
  /^10\./, // Private class A (10.0.0.0/8)
  /^172\.(1[6-9]|2[0-9]|3[01])\./, // Private class B (172.16.0.0/12)
  /^192\.168\./, // Private class C (192.168.0.0/16)
  /^169\.254\./, // Link-local (169.254.0.0/16)
  /^0\./, // Invalid range
]

// Blocked IPv6 ranges
const PRIVATE_IPV6_RANGES = [
  /^::1$/, // Localhost
  /^::ffff:/, // IPv4-mapped IPv6
  /^fc00:/, // Unique local (fc00::/7)
  /^fd00:/, // Unique local (fd00::/8)
  /^fe80:/, // Link-local (fe80::/10)
]

// Blocked hostnames - SSRF protection
const BLOCKED_HOSTNAMES = [
  'localhost',
  // Cloud metadata endpoints
  'metadata.google.internal', // Google Cloud metadata
  'metadata.gce.internal', // Google Compute Engine metadata (legacy)
  '169.254.169.254', // AWS/Azure/GCP metadata service IP
  'metadata.azure.com', // Azure Instance Metadata Service
  'instance-data.ec2.internal', // AWS EC2 instance metadata (internal)
  // Service discovery endpoints
  'consul', // HashiCorp Consul
  'etcd', // etcd key-value store
]

// Blocked ports
const BLOCKED_PORTS = [
  22, // SSH
  23, // Telnet
  25, // SMTP
  53, // DNS
  110, // POP3
  143, // IMAP
  993, // IMAPS
  995, // POP3S
  1433, // SQL Server
  1521, // Oracle
  3306, // MySQL
  5432, // PostgreSQL
  6379, // Redis
  9200, // Elasticsearch
  27017, // MongoDB
]

export interface UrlValidationResult {
  isValid: boolean
  error?: string
  normalizedUrl?: string
}

export function validateMcpServerUrlTemplate(value: string): UrlValidationResult {
  const template = value.trim()
  const reference = '{{env}}'
  const shape = template.replace(MCP_ENV_REFERENCE, (token, key: string, offset: number) => {
    if (!key.trim()) return token
    return offset === 0 ? 'https://example.com' : reference
  })
  const sample = shape
    .replace(
      /^(https?:[/\\]*(?:[^/?#\\]*@)?)(\[[^\]/?#\\]*\]|[^:/?#\\]*)(:[^/?#\\]*)?/i,
      (_, prefix: string, host: string, port = '') => {
        if (host.startsWith('[') && host.includes(reference)) {
          // An IPv6 reference can supply one hex digit or several of the eight groups.
          const otherGroups = host.split(':').length - 1 + Number(host.includes('.'))
          const count = host.includes('::') ? 1 : Math.max(1, 8 - otherGroups)
          host = host
            .replace(reference, Array(count).fill('2').join(':'))
            .replaceAll(reference, '2')
        }
        // Validate the literal digits here. The connection checks the resolved port against policy.
        if (
          port.includes(reference) &&
          URL.canParse(`http://example.com${port.replaceAll(reference, '')}`)
        ) {
          port = ':8080'
        }
        return prefix + host + port
      }
    )
    .replaceAll(reference, 'example')
  const result = validateMcpServerUrl(sample)
  return result.isValid && sample !== template ? { isValid: true, normalizedUrl: template } : result
}

export function validateMcpServerUrl(urlString: string): UrlValidationResult {
  if (!urlString || typeof urlString !== 'string') {
    return {
      isValid: false,
      error: 'URL is required and must be a string',
    }
  }

  if (urlString.includes('{{') || urlString.includes('}}')) {
    return { isValid: false, error: 'Invalid URL format' }
  }

  let url: URL
  try {
    url = new URL(urlString.trim())
  } catch (error) {
    return {
      isValid: false,
      error: 'Invalid URL format',
    }
  }

  if (!['http:', 'https:'].includes(url.protocol)) {
    return {
      isValid: false,
      error: 'Only HTTP and HTTPS protocols are allowed',
    }
  }

  const hostname = url.hostname.toLowerCase()

  if (BLOCKED_HOSTNAMES.includes(hostname)) {
    return {
      isValid: false,
      error: `Hostname '${hostname}' is not allowed for security reasons`,
    }
  }

  if (isIPv4(hostname)) {
    for (const range of PRIVATE_IP_RANGES) {
      if (range.test(hostname)) {
        return {
          isValid: false,
          error: `Private IP addresses are not allowed: ${hostname}`,
        }
      }
    }
  }

  if (hostname.startsWith('[')) {
    const address = hostname.slice(1, -1)
    for (const range of PRIVATE_IPV6_RANGES) {
      if (range.test(address)) {
        return {
          isValid: false,
          error: `Private IPv6 addresses are not allowed: ${hostname}`,
        }
      }
    }
  }

  if (url.port) {
    const port = Number.parseInt(url.port, 10)
    if (BLOCKED_PORTS.includes(port)) {
      return {
        isValid: false,
        error: `Port ${port} is not allowed for security reasons`,
      }
    }
  }

  if (url.toString().length > 2048) {
    return {
      isValid: false,
      error: 'URL is too long (maximum 2048 characters)',
    }
  }

  if (url.protocol === 'https:' && url.port === '80') {
    return {
      isValid: false,
      error: 'HTTPS URLs should not use port 80',
    }
  }

  if (url.protocol === 'http:' && url.port === '443') {
    return {
      isValid: false,
      error: 'HTTP URLs should not use port 443',
    }
  }

  return {
    isValid: true,
    normalizedUrl: url.toString(),
  }
}

function isIPv4(hostname: string): boolean {
  const ipv4Regex =
    /^(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$/
  return ipv4Regex.test(hostname)
}
