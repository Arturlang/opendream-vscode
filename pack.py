"""Make the .vsix of this extension without vsce (a .vsix is a zip with a manifest).

    npm install
    npm run build
    python -I pack.py [out.vsix]
"""
import json, sys, zipfile
from pathlib import Path
from xml.sax.saxutils import escape

HERE = Path(__file__).resolve().parent


def compiled():
    """The compiled files, one for each source file"""
    files = []
    for ts in sorted((HERE / "src").glob("*.ts")):
        js = HERE / "out" / f"{ts.stem}.js"
        if not js.exists():
            sys.exit(f"out/{js.name} is missing. Run npm run build first.")
        if js.stat().st_mtime < ts.stat().st_mtime:
            sys.exit(f"out/{js.name} is older than its source. Run npm run build first.")
        files.append(js.relative_to(HERE).as_posix())
    return files


def main(a):
    files = ["package.json", "README.md", "LICENSE.txt"] + compiled()
    pkg = json.loads((HERE / "package.json").read_text("utf-8"))
    out = Path(a[0]) if a else HERE / f"{pkg['name']}-{pkg['version']}.vsix"
    ident = f"{pkg['publisher']}.{pkg['name']}"
    manifest = f"""<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="{escape(pkg['name'])}" Version="{escape(pkg['version'])}" Publisher="{escape(pkg['publisher'])}"/>
    <DisplayName>{escape(pkg['displayName'])}</DisplayName>
    <Description xml:space="preserve">{escape(pkg['description'])}</Description>
    <Categories>{escape(','.join(pkg.get('categories', [])))}</Categories>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="{escape(pkg['engines']['vscode'])}"/>
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace"/>
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code"/>
  </Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true"/>
  </Assets>
</PackageManifest>
"""
    types = """<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json"/>
  <Default Extension=".js" ContentType="application/javascript"/>
  <Default Extension=".md" ContentType="text/markdown"/>
  <Default Extension=".txt" ContentType="text/plain"/>
  <Default Extension=".vsixmanifest" ContentType="text/xml"/>
</Types>
"""
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", types)
        z.writestr("extension.vsixmanifest", manifest)
        for f in files:
            z.write(HERE / f, f"extension/{f}")
    print(f"{out} ({ident} {pkg['version']})")


if __name__ == "__main__":
    main(sys.argv[1:])
