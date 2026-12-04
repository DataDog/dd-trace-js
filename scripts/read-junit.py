import json
import os
import posixpath
import re
import sys
import xml.etree.ElementTree as ET
from zipfile import ZipFile


MAX_REPORT_BYTES = 64 * 1024 * 1024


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
            file = posixpath.normpath(file.replace("\\", "/"))
            if file in (".", "..") or file.startswith(("/", "../")) or re.match(r"^[a-zA-Z]:", file):
                continue
            if element.find("failure") is not None or element.find("error") is not None:
                status = "fail"
            elif element.find("skipped") is not None:
                status = "skip"
            else:
                status = "pass"
            yield (node_version, file, element.get("classname", ""), element.get("name")), status


def merge_result(results, key, status):
    if key in results and results[key] != status:
        results[key] = None
    else:
        results[key] = status


def read_archive(path):
    with open(path, "rb") as source:
        if os.fstat(source.fileno()).st_size > MAX_REPORT_BYTES:
            raise ValueError("JUnit archive exceeds the size limit")
        with ZipFile(source) as archive:
            metadata = archive.getinfo("junit-job.txt")
            entries = [entry for entry in archive.infolist() if entry.filename.endswith(".xml")]
            if metadata.file_size + sum(entry.file_size for entry in entries) > MAX_REPORT_BYTES:
                raise ValueError("JUnit reports exceed the size limit")
            job_name, matrix = archive.read(metadata).decode("utf-8").split("\n", 1)
            if not job_name:
                raise ValueError("JUnit archive is missing the workflow job name")
            job = json.dumps([job_name, json.loads(matrix) if matrix.strip() else None], sort_keys=True)
            results = {}
            for entry in entries:
                with archive.open(entry) as report:
                    parser = ET.XMLParser(target=JunitTreeBuilder())
                    for case, status in test_results(ET.parse(report, parser=parser).getroot()):
                        merge_result(results, case, status)
            return job, results


def collect_recoveries(archives, attempt):
    jobs = {}
    for artifact in archives:
        try:
            job, results = read_archive(artifact["path"])
        except Exception as error:
            print(f'Could not read JUnit artifact {artifact["path"]} ({type(error).__name__}).', file=sys.stderr)
            continue
        number = artifact["attempt"]
        job_id = artifact["jobId"]
        attempts = jobs.setdefault(job, {})
        prior = attempts.get(number)
        if number not in attempts:
            attempts[number] = job_id, results
        elif prior is None or prior[0] != job_id:
            attempts[number] = None
        else:
            for case, status in results.items():
                merge_result(prior[1], case, status)

    recoveries = []
    for attempts in jobs.values():
        retry = attempts.get(attempt)
        if retry is None:
            continue
        retry_job_id, passed = retry
        for failed_attempt, failed in attempts.items():
            if failed_attempt >= attempt or failed is None:
                continue
            job_id, failed_results = failed
            for case, status in failed_results.items():
                if status == "fail" and passed.get(case) == "pass":
                    _, file, suite, name = case
                    recoveries.append(dict(
                        jobId=job_id, retryJobId=retry_job_id, attempt=failed_attempt,
                        file=file, suite=suite, name=name,
                    ))
    return recoveries


if __name__ == "__main__":
    request = json.load(sys.stdin)
    recoveries = collect_recoveries(request["archives"], request["attempt"])
    json.dump(recoveries, sys.stdout, ensure_ascii=False, separators=(",", ":"))
