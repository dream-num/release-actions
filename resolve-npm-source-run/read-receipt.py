"""Read one bounded receipt in memory; never extract to disk."""
import io
import sys
import zipfile

allowed = {"insider-receipt.json", "package-footprint.observation.json"}
limit = 65536
try:
    data = sys.stdin.buffer.read(limit + 1)
    if len(data) > limit:
        raise ValueError()
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        members = archive.infolist()
        names = [m.filename for m in members]
        if (not members or any(n not in allowed for n in names)
                or names.count("insider-receipt.json") != 1
                or len(names) != len(set(names))):
            raise ValueError()
        receipt_member = next(m for m in members if m.filename == "insider-receipt.json")
        if not 0 < receipt_member.file_size <= limit:
            raise ValueError()
        with archive.open(receipt_member) as receipt:
            body = receipt.read(limit + 1)
        if len(body) != receipt_member.file_size:
            raise ValueError()
    sys.stdout.buffer.write(body)
except Exception:
    sys.exit(1)
