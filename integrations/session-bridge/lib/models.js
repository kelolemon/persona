// Catalog IDs are native configuration selectors; upstream model names can differ.
export function nativeModelCatalog(entries, selected = '', configuredEffort = '') {
  const visible = entries.filter(m => !m.hidden && typeof (m.configName || m.id || m.model) === 'string')
  const matches = m => selected && [m.configName, m.id, m.model].includes(selected)
  const knownDefault = visible.some(matches)
  return visible.map(m => {
    const id = m.configName || m.id || m.model
    const efforts = [...new Set((m.supportedReasoningEfforts ?? []).map(e => typeof e === 'string' ? e : e.reasoningEffort).filter(Boolean))]
    const isDefault = knownDefault ? !!matches(m) : m.isDefault === true
    return { id, name: m.displayName || m.model || id, description: m.description || undefined,
      ...(m.model && m.model !== id ? { resolved: m.model } : {}),
      aliases: [...new Set([m.id, m.model].filter(v => v && v !== id))],
      default: isDefault,
      ...(efforts.length ? { efforts, default_effort: isDefault && efforts.includes(configuredEffort) ? configuredEffort : m.defaultReasoningEffort } : {}),
      ...(m.serviceTiers?.length ? { service_tiers: m.serviceTiers.map(t => ({ id: t.id, name: t.label || t.id, description: t.description, default: t.isDefault === true })) } : {}),
    }
  })
}

export function sameModel(models, a, b) {
  const canonical = value => models.find(m => m.id === value || m.resolved === value || m.aliases?.includes(value))?.id || value
  return canonical(a) === canonical(b)
}

// app-server turns take the runtime slug, while the picker can carry a configuration selector.
export function nativeModel(models, value) {
  const model = models.find(m => m.id === value || m.resolved === value || m.aliases?.includes(value))
  return model?.resolved || model?.id || value
}
