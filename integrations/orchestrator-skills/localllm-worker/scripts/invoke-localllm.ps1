# localllm-worker skill: call `localllm exec` (lllmAgents) as a worker and print its JSON result.
# Installed by `npm run install:orchestrator-skill` in the lllmAgents repo, which fills in the CLI path below.
# Override the CLI with $env:LOCALLLM_CLI (path to dist/index.js or localllm.exe).
param(
    [Parameter(Mandatory = $true)]
    [string]$Cwd,

    [string]$PromptFile,

    [string]$Prompt,

    [string]$SystemFile,

    [ValidateSet("read-only", "edit", "worktree")]
    [string]$Mode = "edit",

    [switch]$AllowBash,

    [int]$MaxTurns = 15,

    [string]$ExpectedFile,

    [string]$ExpectedContains,

    [int]$ExpectedMinBytes = 0,

    # Whole-run limit in seconds. 0 (default) = no limit: local models are slow, and lllmAgents detects a hung
    # server at the transport level. Set it only when you really need a deadline.
    [int]$TimeoutSec = 0,

    [string]$Model,

    # Harness-run verification command (e.g. "cargo test -p minemap-core"). On failure the output is fed back to the worker.
    [string]$VerifyCmd,

    [int]$VerifyTimeoutSec = 0,

    # Files preloaded into the first prompt, separated by ';' (each "path" or "path:start-end", relative to -Cwd).
    [string]$ContextFiles,

    # sessionId from a previous result. Continues that conversation; -Prompt/-PromptFile become optional.
    [string]$Resume
)

$ErrorActionPreference = "Stop"

$cliEntry = $env:LOCALLLM_CLI
if (-not $cliEntry) {
    $cliEntry = "__LOCALLLM_CLI__"
}
if ($cliEntry -eq ("__LOCALLLM" + "_CLI__") -or -not (Test-Path $cliEntry)) {
    Write-Error "localllm CLI not found: $cliEntry (run 'npm run build' and 'npm run install:orchestrator-skill' in lllmAgents, or set LOCALLLM_CLI)"
    exit 2
}
$useNode = $cliEntry.ToLower().EndsWith(".js")

$resolvedPrompt = $Prompt
if ($PromptFile) {
    if (-not (Test-Path $PromptFile)) {
        Write-Error "PromptFile not found: $PromptFile"
        exit 2
    }
    $resolvedPrompt = Get-Content -Path $PromptFile -Raw -Encoding UTF8
}
if ([string]::IsNullOrWhiteSpace($resolvedPrompt)) {
    if (-not $Resume) {
        Write-Error "Either -PromptFile or non-empty -Prompt is required (or -Resume <sessionId>)."
        exit 2
    }
    $resolvedPrompt = ""
}

if (-not $SystemFile -and -not $Resume) {
    $candidateSystem = Join-Path $Cwd ".localllm\worker-system.md"
    if (Test-Path $candidateSystem) {
        $SystemFile = $candidateSystem
    }
}

# Prepend Cargo and LLVM-MinGW bin paths so --allow-bash can run cargo test/clippy cleanly.
$extraPaths = @()
$cargoBin = Join-Path $env:USERPROFILE ".cargo\bin"
if (Test-Path $cargoBin) {
    $extraPaths += $cargoBin
}
$winGetPackages = Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Packages"
if (Test-Path $winGetPackages) {
    $clangExe = Get-ChildItem -Path $winGetPackages -Recurse -Filter "x86_64-w64-mingw32-clang.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($clangExe) {
        $extraPaths += $clangExe.DirectoryName
    }
}
if ($extraPaths.Count -gt 0) {
    $env:PATH = ($extraPaths -join ";") + ";" + $env:PATH
}

if ($Resume) {
    # Resume reuses mode / cwd / allow-bash / system / verify-cmd saved with the session.
    $execArgs = @(
        "exec",
        "--resume", $Resume,
        "--max-turns", "$MaxTurns",
        "--output-format", "json"
    )
} else {
    $execArgs = @(
        "exec",
        "--mode", $Mode,
        "--cwd", $Cwd,
        "--max-turns", "$MaxTurns",
        "--output-format", "json"
    )
    if ($AllowBash) {
        $execArgs += "--allow-bash"
    }
}
if ($TimeoutSec -gt 0) {
    $execArgs += @("--timeout", "$TimeoutSec")
}
if ($VerifyCmd) {
    $execArgs += @("--verify-cmd", $VerifyCmd)
}
if ($VerifyTimeoutSec -gt 0) {
    $execArgs += @("--verify-timeout", "$VerifyTimeoutSec")
}
if ($ContextFiles) {
    foreach ($cf in ($ContextFiles -split ';')) {
        if (-not [string]::IsNullOrWhiteSpace($cf)) {
            $execArgs += @("--context-file", $cf.Trim())
        }
    }
}
if ($Model) {
    $execArgs += @("--model", $Model)
}
if ($SystemFile) {
    if (-not (Test-Path $SystemFile)) {
        Write-Error "SystemFile not found: $SystemFile"
        exit 2
    }
    # Pass the file path, not its text: quotes in the text broke Windows PowerShell 5.1 argument passing,
    # and long rules can exceed the command-line length limit.
    $execArgs += @("--system-file", (Resolve-Path $SystemFile).Path)
}
if ($ExpectedFile) {
    $execArgs += @("--expected-file", $ExpectedFile)
}
if ($ExpectedContains) {
    $execArgs += @("--expected-contains", $ExpectedContains)
}
if ($ExpectedMinBytes -gt 0) {
    $execArgs += @("--expected-min-bytes", "$ExpectedMinBytes")
}

$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

# Windows PowerShell 5.1 (and 7.x before 7.3 / Legacy mode) does not escape embedded double quotes when
# calling native programs, so an argument like -VerifyCmd 'node -e "..."' was split into several arguments.
$legacyArgPassing = ($PSVersionTable.PSVersion -lt [version]"7.3") -or ((Get-Variable PSNativeCommandArgumentPassing -ValueOnly -ErrorAction SilentlyContinue) -eq "Legacy")
if ($legacyArgPassing) {
    $execArgs = @($execArgs | ForEach-Object {
        $a = [string]$_
        if ($a.Contains('"')) {
            # MSVCRT rules: double the backslashes that precede a quote, then escape the quote
            $a = [regex]::Replace($a, '(\\*)"', { param($m) ($m.Groups[1].Value * 2) + '\"' })
            # an argument ending in backslashes would escape the closing quote PowerShell adds
            $a = [regex]::Replace($a, '(\\+)$', { param($m) $m.Groups[1].Value * 2 })
        }
        $a
    })
}

if ($useNode) {
    $resolvedPrompt | & node $cliEntry @execArgs
} else {
    $resolvedPrompt | & $cliEntry @execArgs
}
exit $LASTEXITCODE
