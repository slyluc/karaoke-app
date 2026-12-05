<#
.SYNOPSIS
    Lets phones on your home network reach the karaoke server through Windows Firewall.

.DESCRIPTION
    Adds two inbound "allow" rules to Windows Firewall:

        TCP 8443   the secure karaoke pages (phones as microphones and remotes)
        TCP 8080   the phone setup page (installing the certificate)

    The rules apply only to networks that Windows treats as "Private" (your home network),
    never to "Public" ones. Nothing else on the computer is changed.

    Run it once, from a PowerShell window opened with "Run as administrator".
    Run it again with -Remove to delete the rules.

    The karaoke server itself never changes the firewall. This script is the only thing
    that does, and only when you run it yourself.

.PARAMETER Remove
    Delete the rules this script created.

.PARAMETER HttpsPort
    Port of the secure pages. Only needed if you changed KARAOKE_HTTPS_PORT.

.PARAMETER HttpPort
    Port of the setup page. Only needed if you changed KARAOKE_HTTP_PORT.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\server\tools\allow-firewall.ps1

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\server\tools\allow-firewall.ps1 -Remove
#>
[CmdletBinding()]
param(
    [switch]$Remove,
    [ValidateRange(1, 65535)][int]$HttpsPort = 8443,
    [ValidateRange(1, 65535)][int]$HttpPort = 8080
)

$ErrorActionPreference = 'Stop'
$group = 'Karaoke app'

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host ''
    Write-Host 'This script changes Windows Firewall rules, so it has to run as administrator.' -ForegroundColor Yellow
    Write-Host 'Open the Start menu, type "PowerShell", choose "Run as administrator", and run it again there.'
    Write-Host ''
    exit 1
}

# Start clean, so running the script twice (or with other ports) never leaves duplicates.
$existing = @(Get-NetFirewallRule -Group $group -ErrorAction SilentlyContinue)
if ($existing.Count -gt 0) {
    $existing | Remove-NetFirewallRule
}

if ($Remove) {
    Write-Host ("Removed {0} karaoke firewall rule(s)." -f $existing.Count)
    exit 0
}

$rules = @(
    @{ Name = "Karaoke app - secure pages (TCP $HttpsPort)"; Port = $HttpsPort; Text = 'Phones as microphones and remotes for the local karaoke app.' },
    @{ Name = "Karaoke app - phone setup page (TCP $HttpPort)"; Port = $HttpPort; Text = 'Certificate setup page of the local karaoke app.' }
)
foreach ($rule in $rules) {
    New-NetFirewallRule -DisplayName $rule.Name -Group $group -Description $rule.Text `
        -Direction Inbound -Action Allow -Protocol TCP -LocalPort $rule.Port -Profile Private | Out-Null
    Write-Host ("Added: {0}" -f $rule.Name)
}

Write-Host ''
Write-Host 'Done. Phones on your home network can now reach the karaoke server.'
Write-Host ''

# The rules only count on "Private" networks. Say so if the current network is not one.
$profiles = @(Get-NetConnectionProfile -ErrorAction SilentlyContinue)
foreach ($netProfile in $profiles) {
    Write-Host ("Network '{0}' is set to: {1}" -f $netProfile.Name, $netProfile.NetworkCategory)
}
if (@($profiles | Where-Object { $_.NetworkCategory -eq 'Public' }).Count -gt 0) {
    Write-Host ''
    Write-Host 'A network above is set to "Public". The rules do not apply there.' -ForegroundColor Yellow
    Write-Host 'If that is your home network, switch it to "Private":'
    Write-Host '  Settings > Network & internet > Wi-Fi (or Ethernet) > your network > Network profile type > Private network'
}
Write-Host ''
Write-Host 'If phones still cannot connect: when Windows once asked whether to allow Python and the answer was'
Write-Host '"Cancel", a blocking entry for Python was saved, and it wins over these rules. Remove it under'
Write-Host '  Control Panel > Windows Defender Firewall > Allow an app or feature through Windows Defender Firewall'
Write-Host '(untick or remove the "Python" entries), then start the karaoke server again.'
Write-Host ''
Write-Host 'To undo everything this script did:  allow-firewall.ps1 -Remove'
