import io
import json
import sys
import xml.etree.ElementTree as ET
from zipfile import ZipFile


class JunitTreeBuilder(ET.TreeBuilder):
    def doctype(self, name, public_id, system_id):
        raise ValueError("JUnit reports cannot contain a document type")


def test_results(root):
    pending = [(root, None, None)]
    while pending:
        element, suite_file, node_version = pending.pop()
        file = element.get("file") or suite_file
        if element.tag in ("testsuites", "testsuite"):
            version = element.find("./properties/property[@name='node_version']")
            if version is not None:
                node_version = version.get("value")
            pending.extend((child, file, node_version) for child in element)
        elif element.tag == "testcase" and file and element.get("name"):
            if element.find("failure") is not None or element.find("error") is not None:
                status = "fail"
            elif element.find("skipped") is not None:
                status = "skip"
            else:
                status = "pass"
            yield dict(
                file=file, suite=element.get("classname", ""), name=element.get("name"),
                status=status, nodeVersion=node_version,
            )


def read_reports(archive, max_bytes):
    entries = [entry for entry in archive.infolist() if entry.filename.endswith(".xml")]
    if sum(entry.file_size for entry in entries) > max_bytes:
        raise ValueError("JUnit reports exceed the size limit")
    for entry in entries:
        with archive.open(entry) as report:
            parser = ET.XMLParser(target=JunitTreeBuilder())
            yield from test_results(ET.parse(report, parser=parser).getroot())


if __name__ == "__main__":
    max_bytes = int(sys.argv[1])
    contents = sys.stdin.buffer.read(max_bytes + 1)
    if len(contents) > max_bytes:
        raise ValueError("JUnit archive exceeds the size limit")
    with ZipFile(io.BytesIO(contents)) as archive:
        json.dump(list(read_reports(archive, max_bytes)), sys.stdout)
