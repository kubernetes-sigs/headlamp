{{/*
Expand the name of the chart.
*/}}
{{- define "headlamp.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Build the name of the administrator settings ConfigMap.
*/}}
{{- define "headlamp.adminSettingsName" -}}
{{- printf "%s-admin-settings" (include "headlamp.fullname" . | trunc 48 | trimSuffix "-") }}
{{- end }}

{{/*
Resolve an optional external ConfigMap or Secret source for administrator settings.
Validates that at most one source is set and returns JSON with enabled/kind/name/key.
*/}}
{{- define "headlamp.adminSettingsSource" -}}
{{- $raw := .Values.config.settingsSource | default dict -}}
{{- $rawConfigMap := "" -}}
{{- if hasKey $raw "existingConfigMap" -}}
  {{- $rawConfigMap = toString $raw.existingConfigMap -}}
{{- end -}}
{{- $rawSecret := "" -}}
{{- if hasKey $raw "existingSecret" -}}
  {{- $rawSecret = toString $raw.existingSecret -}}
{{- end -}}
{{- $configMap := trim $rawConfigMap -}}
{{- $secret := trim $rawSecret -}}
{{- if and (ne $rawConfigMap "") (eq $configMap "") -}}
  {{- fail "config.settingsSource.existingConfigMap must not be whitespace-only" -}}
{{- end -}}
{{- if and (ne $rawSecret "") (eq $secret "") -}}
  {{- fail "config.settingsSource.existingSecret must not be whitespace-only" -}}
{{- end -}}
{{- if and (ne $configMap "") (ne $secret "") -}}
  {{- fail "config.settingsSource.existingConfigMap and config.settingsSource.existingSecret are mutually exclusive" -}}
{{- end -}}
{{- $key := "settings.json" -}}
{{- if hasKey $raw "key" -}}
  {{- $key = trim (toString $raw.key) -}}
{{- end -}}
{{- $enabled := or (ne $configMap "") (ne $secret "") -}}
{{- if and $enabled (eq $key "") -}}
  {{- fail "config.settingsSource.key must be non-empty when an external settings source is configured" -}}
{{- end -}}
{{- $kind := "" -}}
{{- $name := "" -}}
{{- if ne $configMap "" -}}
  {{- $kind = "configMap" -}}
  {{- $name = $configMap -}}
{{- else if ne $secret "" -}}
  {{- $kind = "secret" -}}
  {{- $name = $secret -}}
{{- end -}}
{{- dict "enabled" $enabled "kind" $kind "name" $name "key" $key | toJson -}}
{{- end }}

{{/*
Build the admin settings document. Per-plugin settings in pluginsManager configuration
act as defaults; explicit config.settings values take precedence.
*/}}
{{- define "headlamp.adminSettings" -}}
{{- $settings := deepCopy (.Values.config.settings | default dict) -}}
{{- $defaults := deepCopy (get $settings "defaults" | default dict) -}}
{{- $pluginDefaults := deepCopy (get $defaults "plugins" | default dict) -}}
{{- if .Values.pluginsManager.enabled -}}
  {{- $managerConfig := .Values.pluginsManager.config | default (fromYaml (.Values.pluginsManager.configContent | default "{}")) -}}
  {{- range ($managerConfig.plugins | default list) -}}
    {{- if hasKey . "settings" -}}
      {{- if not (kindIs "map" .settings) -}}
        {{- fail (printf "pluginsManager plugin %q settings must be a mapping" (.name | default "")) -}}
      {{- end -}}
      {{- $settingsName := .settingsName | default .name -}}
      {{- $explicit := dict -}}
      {{- if hasKey $pluginDefaults $settingsName -}}
        {{- $rawExplicit := index $pluginDefaults $settingsName -}}
        {{- if and (not (kindIs "invalid" $rawExplicit)) (not (kindIs "map" $rawExplicit)) -}}
          {{- fail (printf "config.settings.defaults.plugins.%s must be a mapping" $settingsName) -}}
        {{- end -}}
        {{- if kindIs "map" $rawExplicit -}}
          {{- $explicit = deepCopy $rawExplicit -}}
        {{- end -}}
      {{- end -}}
      {{- $managerWrapped := hasKey .settings "$value" -}}
      {{- $explicitWrapped := hasKey $explicit "$value" -}}
      {{- if and $managerWrapped $explicitWrapped -}}
        {{- $merged := deepCopy $explicit -}}
        {{- $mgrVal := index .settings "$value" -}}
        {{- $expVal := index $explicit "$value" -}}
        {{- if and (kindIs "map" $mgrVal) (kindIs "map" $expVal) -}}
          {{- $mergedVal := deepCopy $mgrVal -}}
          {{- range $key, $value := $expVal -}}
            {{- $_ := set $mergedVal $key $value -}}
          {{- end -}}
          {{- $_ := set $merged "$value" $mergedVal -}}
        {{- end -}}
        {{- $_ := set $pluginDefaults $settingsName $merged -}}
      {{- else if $explicitWrapped -}}
        {{- $merged := deepCopy $explicit -}}
        {{- $expVal := index $explicit "$value" -}}
        {{- if kindIs "map" $expVal -}}
          {{- $mergedVal := deepCopy .settings -}}
          {{- range $key, $value := $expVal -}}
            {{- $_ := set $mergedVal $key $value -}}
          {{- end -}}
          {{- $_ := set $merged "$value" $mergedVal -}}
        {{- end -}}
        {{- $_ := set $pluginDefaults $settingsName $merged -}}
      {{- else if $managerWrapped -}}
        {{- $merged := deepCopy .settings -}}
        {{- $mgrVal := index .settings "$value" -}}
        {{- if kindIs "map" $mgrVal -}}
          {{- $mergedVal := deepCopy $mgrVal -}}
          {{- range $key, $value := $explicit -}}
            {{- $_ := set $mergedVal $key $value -}}
          {{- end -}}
          {{- $_ := set $merged "$value" $mergedVal -}}
        {{- else if $explicit -}}
          {{- $merged = $explicit -}}
        {{- end -}}
        {{- $_ := set $pluginDefaults $settingsName $merged -}}
      {{- else -}}
        {{- $merged := deepCopy .settings -}}
        {{- range $key, $value := $explicit -}}
          {{- $_ := set $merged $key $value -}}
        {{- end -}}
        {{- $_ := set $pluginDefaults $settingsName $merged -}}
      {{- end -}}
    {{- end -}}
  {{- end -}}
{{- end -}}
{{- if $pluginDefaults -}}
  {{- $_ := set $defaults "plugins" $pluginDefaults -}}
{{- end -}}
{{- if $defaults -}}
  {{- $_ := set $settings "defaults" $defaults -}}
{{- end -}}
{{- toJson $settings -}}
{{- end }}

{{/*
Return the plugin manager configuration as YAML. Structured config takes
precedence over the legacy configContent string.
*/}}
{{- define "headlamp.pluginsManagerConfig" -}}
{{- if .Values.pluginsManager.config -}}
{{- toYaml .Values.pluginsManager.config -}}
{{- else -}}
{{- .Values.pluginsManager.configContent -}}
{{- end -}}
{{- end }}

{{/*
Create a default fully qualified app name.
We truncate at 63 chars because some Kubernetes name fields are limited to this (by the DNS naming spec).
If release name contains chart name it will be used as a full name.
*/}}
{{- define "headlamp.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Expand the namespace of the release.
Allows overriding it for multi-namespace deployments in combined charts.
*/}}
{{- define "headlamp.namespace" -}}
  {{- if .Values.namespaceOverride }}
    {{- .Values.namespaceOverride | trunc 63 | trimSuffix "-" -}}
  {{- else if .Release.Namespace }}
    {{- .Release.Namespace | trunc 63 | trimSuffix "-" -}}
  {{- else -}}
    default
  {{- end -}}
{{- end -}}

{{/*
Create chart name and version as used by the chart label.
*/}}
{{- define "headlamp.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels
*/}}
{{- define "headlamp.labels" -}}
helm.sh/chart: {{ include "headlamp.chart" . }}
{{ include "headlamp.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/*
Selector labels
*/}}
{{- define "headlamp.selectorLabels" -}}
app.kubernetes.io/name: {{ include "headlamp.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/*
Create the name of the service account to use
*/}}
{{- define "headlamp.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "headlamp.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}


{{/*
Resolve the chart-managed ClusterRoleBinding state. Return JSON so all
templates use the same live lookup, ownership, and tracking decisions.
*/}}
{{- define "headlamp.clusterRoleBinding.state" -}}
{{- $create := .Values.clusterRoleBinding.create -}}
{{- $automaticUpgrade := and .Release.IsUpgrade (not (kindIs "bool" $create)) -}}
{{- $name := printf "%s-admin" (include "headlamp.fullname" .) -}}
{{- $previouslyManaged := true -}}
{{- $deploymentFound := false -}}
{{- if $automaticUpgrade -}}
  {{- /* Missing tracking identifies a legacy release. Preserve its binding
         only if the binding itself still proves Helm ownership. */}}
  {{- $deployment := lookup "apps/v1" "Deployment" (include "headlamp.namespace" .) (include "headlamp.fullname" .) -}}
  {{- if not (empty $deployment) -}}
    {{- $deploymentFound = true -}}
    {{- $annotations := default (dict) $deployment.metadata.annotations -}}
    {{- if hasKey $annotations "headlamp.dev/cluster-role-binding-managed" -}}
      {{- $previouslyManaged = eq (get $annotations "headlamp.dev/cluster-role-binding-managed") "true" -}}
    {{- end -}}
  {{- end -}}
{{- end -}}
{{- $existing := dict -}}
{{- if and $automaticUpgrade $previouslyManaged -}}
  {{- $existing = lookup "rbac.authorization.k8s.io/v1" "ClusterRoleBinding" "" $name -}}
{{- end -}}
{{- $owned := false -}}
{{- if not (empty $existing) -}}
  {{- $annotations := default (dict) $existing.metadata.annotations -}}
  {{- $owned = and
        (eq (get $annotations "meta.helm.sh/release-name") .Release.Name)
        (eq (get $annotations "meta.helm.sh/release-namespace") .Release.Namespace) -}}
{{- end -}}
{{- $enabled := and $automaticUpgrade $owned -}}
{{- if kindIs "bool" $create -}}
  {{- $enabled = $create -}}
{{- end -}}
{{- $serviceAccountName := include "headlamp.serviceAccountName" . -}}
{{- $serviceAccountNamespace := include "headlamp.namespace" . -}}
{{- $bindsServiceAccount := false -}}
{{- range (default (list) $existing.subjects) -}}
  {{- if and (eq (get . "kind") "ServiceAccount") (eq (get . "name") $serviceAccountName) (eq (default "" (get . "namespace")) $serviceAccountNamespace) -}}
    {{- $bindsServiceAccount = true -}}
  {{- end -}}
{{- end -}}
{{- dict
      "automaticUpgrade" $automaticUpgrade
      "bindsServiceAccount" $bindsServiceAccount
      "deploymentFound" $deploymentFound
      "enabled" $enabled
      "existing" $existing
      "name" $name
      "owned" $owned
      "previouslyManaged" $previouslyManaged
      "serviceAccountName" $serviceAccountName
      "serviceAccountNamespace" $serviceAccountNamespace
      | toJson -}}
{{- end -}}


{{/*
Expand Kubernetes-style environment references once, preserving pod-only values
as unknown and escaped dollars as literals. Return JSON state.
*/}}
{{- define "headlamp.literalEnvValue" -}}
{{- $known := .state.known -}}
{{- $value := .state.value -}}
{{- if and $known (not (default false .state.expanded)) -}}
  {{- $pattern := "\\$\\$|\\$\\([^)]*\\)" -}}
  {{- $parts := regexSplit $pattern $value -1 -}}
  {{- $resolved := index $parts 0 -}}
  {{- range $index, $token := regexFindAll $pattern $value -1 -}}
    {{- $replacement := $token -}}
    {{- if eq $token "$$" -}}
      {{- $replacement = "$" -}}
    {{- else -}}
      {{- $name := trimPrefix "$(" (trimSuffix ")" $token) -}}
      {{- $entry := get $.environment $name -}}
      {{- if and $entry $entry.known -}}
        {{- $replacement = $entry.value -}}
      {{- else -}}
        {{- $known = false -}}
      {{- end -}}
    {{- end -}}
    {{- $resolved = printf "%s%s%s" $resolved $replacement (index $parts (add1 $index)) -}}
  {{- end -}}
  {{- $value = $resolved -}}
{{- end -}}
{{- dict "known" $known "value" $value "expanded" true | toJson -}}
{{- end -}}

{{/*
Resolve a discovery boolean using literal environment values.
Return JSON with known/enabled/valid fields; pod-only values stay unknown.
*/}}
{{- define "headlamp.discoveryFlagState" -}}
{{- $state := include "headlamp.literalEnvValue" . | fromJson -}}
{{- $known := $state.known -}}
{{- $value := $state.value -}}
{{- $enabled := and $known (has $value (list "1" "t" "T" "TRUE" "true" "True")) -}}
{{- $valid := and $known (or $enabled (has $value (list "0" "f" "F" "FALSE" "false" "False"))) -}}
{{- dict "known" $known "value" $value "expanded" true "enabled" $enabled "valid" $valid | toJson -}}
{{- end -}}

{{/*
Check if readOnlyRootFilesystem is enabled, returns string "true" if enabled, otherwise returns "false".
*/}}
{{- define "headlamp.readOnlyRootFilesystem" -}}
{{- $securityContextReadOnly := and .securityContext (hasKey .securityContext "readOnlyRootFilesystem") .securityContext.readOnlyRootFilesystem -}}
{{- if $securityContextReadOnly -}}true{{- else -}}false{{- end -}}
{{- end }}

{{/*
Return "true" when two non-empty normalized paths are identical or one is an
ancestor directory of the other on a "/" path-segment boundary.
*/}}
{{- define "headlamp.pathsOverlap" -}}
{{- $rawA := .a | default "" | toString -}}
{{- $rawB := .b | default "" | toString -}}
{{- if and (ne $rawA "") (ne $rawB "") -}}
  {{- $a := clean $rawA -}}
  {{- $b := clean $rawB -}}
  {{- if or
        (eq $a $b)
        (and (eq $a "/") (hasPrefix "/" $b))
        (and (eq $b "/") (hasPrefix "/" $a))
        (hasPrefix (printf "%s/" $a) $b)
        (hasPrefix (printf "%s/" $b) $a) -}}true{{- else -}}false{{- end -}}
{{- else -}}false{{- end -}}
{{- end }}

{{/*
Compute whether to auto-add a writable /tmp emptyDir for a container with
readOnlyRootFilesystem: true.

- addMount is false when the user already has a volumeMount at /tmp
  (avoids duplicate mountPath).
- addVolume is false when the user already has a /tmp mount (avoids an
  orphaned volume) OR when a volume with mountName already exists (allows
  users to supply their own headlamp-tmp with custom emptyDir settings
  such as sizeLimit, while the chart still wires up the /tmp mount).

Input (dict):
  volumeMounts - list of existing volumeMounts for this container
  volumes      - list of existing pod-level volumes
  readOnly     - bool: is readOnlyRootFilesystem active for this container
  mountName    - string: name for the auto-created volume (e.g. "headlamp-tmp")

Output (YAML dict, intended for use with fromYaml):
  addMount: bool
  addVolume: bool
*/}}
{{- define "headlamp.tmpVolumeContext" -}}
{{- $hasTmpMount := false -}}
{{- range .volumeMounts -}}
  {{- if eq .mountPath "/tmp" -}}{{- $hasTmpMount = true -}}{{- end -}}
{{- end -}}
{{- $hasTmpVolume := false -}}
{{- range .volumes -}}
  {{- if eq .name $.mountName -}}{{- $hasTmpVolume = true -}}{{- end -}}
{{- end -}}
addMount: {{ and .readOnly (not $hasTmpMount) }}
addVolume: {{ and .readOnly (not $hasTmpMount) (not $hasTmpVolume) }}
{{- end }}
