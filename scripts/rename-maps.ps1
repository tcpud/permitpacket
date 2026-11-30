<#
Rename Tahoe Cedars map PDFs before uploading.

  1. Removes the word "Permit" from each name.
  2. Adds "_Imagery" or "_No Imagery" to the end, based on which folder
     the file is in.

  Ph1_Permit_7TH AVE 7012.pdf  ->  Ph1_7TH AVE 7012_Imagery.pdf     (imagery folder)
                               ->  Ph1_7TH AVE 7012_No Imagery.pdf  (other folder)

PREVIEW (changes nothing):
  .\rename-maps.ps1 -ImageryFolder "C:\...\Imagery" -NoImageryFolder "C:\...\No Imagery"

RENAME FOR REAL: add -Apply to the same command.

After renaming, it saves map-names.txt (names and sizes) to your Downloads
folder, and rename-log.csv (old and new names) next to it in case you need
to undo.
#>
param(
  [Parameter(Mandatory = $true)] [string]$ImageryFolder,
  [Parameter(Mandatory = $true)] [string]$NoImageryFolder,
  [switch]$Apply
)

$ErrorActionPreference = "Stop"

function Get-NewName([string]$name, [string]$tag) {
  $stem = [IO.Path]::GetFileNameWithoutExtension($name)
  $ext  = [IO.Path]::GetExtension($name)

  # 1. Remove the word "Permit" (whole word only, any capitalization)
  $stem = $stem -replace '(^|[_\s-])permit(?=[_\s-]|$)', '$1'
  $stem = $stem -replace '([_\s-])\1+', '$1'
  $stem = $stem.Trim(' ', '_', '-')

  # 2. Add the tag, unless the name already ends with one
  if ($stem -notmatch '[_\s-](no[_\s-]?)?imagery$') {
    $stem = "${stem}_$tag"
  }
  return "$stem$ext"
}

$sets = @(
  @{ Folder = $ImageryFolder;   Tag = "Imagery" },
  @{ Folder = $NoImageryFolder; Tag = "No Imagery" }
)

$plan = @()
foreach ($set in $sets) {
  if (-not (Test-Path -LiteralPath $set.Folder -PathType Container)) {
    throw "Folder not found: $($set.Folder)"
  }
  Get-ChildItem -LiteralPath $set.Folder -Filter *.pdf -File | ForEach-Object {
    $plan += [pscustomobject]@{
      Folder  = $set.Folder
      OldName = $_.Name
      NewName = Get-NewName $_.Name $set.Tag
      SizeKB  = [math]::Round($_.Length / 1KB)
    }
  }
}

if ($plan.Count -eq 0) { throw "No PDF files found in either folder." }

# Problems to stop on: two files ending up with the same name in a folder,
# or a new name that already exists as a different file.
$problems = @()
$plan | Group-Object Folder, NewName | Where-Object Count -gt 1 | ForEach-Object {
  $problems += "Same new name twice: $($_.Group[0].NewName) <- $($_.Group.OldName -join ', ')"
}
foreach ($p in $plan) {
  if ($p.OldName -ne $p.NewName -and (Test-Path -LiteralPath (Join-Path $p.Folder $p.NewName))) {
    $problems += "Already exists: $($p.NewName) in $($p.Folder)"
  }
}

$changing = @($plan | Where-Object { $_.OldName -ne $_.NewName })
Write-Host ""
Write-Host "Imagery folder:    $((@($plan | Where-Object Folder -eq $ImageryFolder)).Count) PDFs"
Write-Host "No imagery folder: $((@($plan | Where-Object Folder -eq $NoImageryFolder)).Count) PDFs"
Write-Host "To rename:         $($changing.Count)"
Write-Host ""
$changing | Select-Object -First 6 | ForEach-Object {
  Write-Host "  $($_.OldName)  ->  $($_.NewName)"
}
if ($changing.Count -gt 6) { Write-Host "  ...and $($changing.Count - 6) more" }

if ($problems.Count) {
  Write-Host ""
  Write-Host "Stopped. Fix these first, nothing was renamed:" -ForegroundColor Red
  $problems | ForEach-Object { Write-Host "  $_" -ForegroundColor Red }
  exit 1
}

if (-not $Apply) {
  Write-Host ""
  Write-Host "Preview only. Nothing was renamed. Run again with -Apply to rename." -ForegroundColor Yellow
  exit 0
}

$downloads = Join-Path $HOME "Downloads"
$plan | Select-Object Folder, OldName, NewName |
  Export-Csv (Join-Path $downloads "rename-log.csv") -NoTypeInformation -Encoding UTF8

foreach ($p in $changing) {
  Rename-Item -LiteralPath (Join-Path $p.Folder $p.OldName) -NewName $p.NewName
}

$plan | ForEach-Object { "$($_.NewName)`t$($_.SizeKB)" } |
  Set-Content (Join-Path $downloads "map-names.txt") -Encoding UTF8

Write-Host ""
Write-Host "Renamed $($changing.Count) files." -ForegroundColor Green
Write-Host "Saved map-names.txt and rename-log.csv to your Downloads folder."
