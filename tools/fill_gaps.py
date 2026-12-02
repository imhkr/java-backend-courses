"""Moves Maven into the build course and adds the topics found missing. Run once from the repo root,
with no generator running (it renames status keys). Safe to run again."""
import json, os, re, shutil, subprocess, sys

if subprocess.run(["pgrep", "-f", "tools/generate.mjs"], capture_output=True).returncode == 0:
    sys.exit("stop the generator first")


def slug(s):
    return re.sub(r'[^a-z0-9]+', '-', s.lower()).strip('-')


def load(p):
    return json.load(open(p))


def save(p, d):
    json.dump(d, open(p, "w"), indent=1)


def course(name):
    return load(f"courses/{name}/course.json")


def lesson(title, level):
    return {"slug": slug(title), "title": title, "difficulty": level}


def chapter(data, title):
    return next((c for c in data["chapters"] if c["title"] == title), None)


def add(data, chapter_title, level, titles, front=False):
    c = chapter(data, chapter_title)
    if not c:
        c = {"number": 0, "title": chapter_title, "lessons": []}
        data["chapters"].append(c)
    have = {l["slug"] for ch in data["chapters"] for l in ch["lessons"]}
    new = [lesson(t, level) for t in titles.split("; ") if slug(t) not in have]
    c["lessons"] = new + c["lessons"] if front else c["lessons"] + new


def renumber(data):
    for i, c in enumerate(data["chapters"]):
        c["number"] = i


# ---- move Maven basics from Spring Boot into the build course
boot, build = course("spring-boot"), course("build-and-git")
old = chapter(boot, "Build Tool: Maven")
if old:
    moved = old["lessons"]
    boot["chapters"].remove(old)
    maven = chapter(build, "Maven")
    maven["lessons"] = moved + maven["lessons"]
    status, coverage = load("tools/status.json"), load("tools/coverage.json")
    for l in moved:
        for folder, ext in (("lessons", "md"), ("quizzes", "json"), ("interview", "json"), ("thumbs", "svg")):
            src = f"courses/spring-boot/{folder}/{l['slug']}.{ext}"
            if os.path.exists(src):
                os.makedirs(f"courses/build-and-git/{folder}", exist_ok=True)
                shutil.move(src, f"courses/build-and-git/{folder}/{l['slug']}.{ext}")
        for table in (status, coverage):
            if f"spring-boot/{l['slug']}" in table:
                table[f"build-and-git/{l['slug']}"] = table.pop(f"spring-boot/{l['slug']}")
    save("tools/status.json", status)
    save("tools/coverage.json", coverage)
    renumber(boot)
    save("courses/spring-boot/course.json", boot)
    save("courses/build-and-git/course.json", build)

# ---- gaps in existing courses: (course, chapter, level, lessons, put first)
GAPS = [
    ("build-and-git", "Maven", "Intermediate", "Testing, Quality and Packaging Plugins; Publishing Artifacts and Private Repositories", False),
    ("build-and-git", "Team Git", "Intermediate", "Tags, Cherry-Pick, Stash and Bisect; Git Hooks and Commit Conventions", False),
    ("core-java", "Language Foundations", "Beginner", "Variables, Operators and Control Flow; Arrays and Methods; Packages, Access Modifiers and static; Numbers, Math and BigDecimal", False),
    ("core-java", "Object-Oriented Java", "Beginner", "Nested, Inner and Anonymous Classes; Comparable and Comparator", False),
    ("core-java", "Errors and I/O", "Intermediate", "Regular Expressions; The Java HTTP Client", False),
    ("core-java", "Concurrency", "Advanced", "ThreadLocal and Its Leaks; Synchronizers: Latches, Semaphores and Barriers; Fork/Join Framework", False),
    ("core-java", "JVM Internals", "Advanced", "Strong, Soft, Weak and Phantom References; Benchmarking with JMH", False),
    ("spring-boot", "Web Beyond REST", "Intermediate", "File Uploads and Downloads; WebSockets and Server-Sent Events; GraphQL with Spring; gRPC with Spring; Reactive Programming and Project Reactor; Spring WebFlux", False),
    ("spring-boot", "Structuring Applications", "Intermediate", "Project Structure and Layering; Spring Modulith; Sending Email and Notifications", False),
    ("spring-cloud-microservices", "Event-Driven Microservices", "Advanced", "CQRS and Event Sourcing; Change Data Capture with Debezium", False),
    ("spring-cloud-microservices", "Designing Services", "Intermediate", "Idempotency and API Design Across Services; The Strangler Fig Migration", False),
    ("spring-security", "Web Attacks and Defences", "Intermediate", "OWASP Top 10 for Java Developers", True),
    ("spring-security", "Production Security", "Advanced", "Encryption, Hashing and Signing; TLS and Mutual TLS; Dependency Vulnerability Scanning", False),
    ("sql-databases", "Advanced SQL", "Intermediate", "Views, Stored Procedures and Triggers; JSON Columns", False),
    ("sql-databases", "Java and the Database", "Intermediate", "Full-Text Search and Elasticsearch", False),
    ("kafka", "Operating Kafka", "Advanced", "Kafka Connect; Securing Kafka", False),
    ("java-testing", "Quality", "Advanced", "Architecture Tests with ArchUnit", False),
    ("kubernetes", "Operations", "Advanced", "Custom Resources and Operators; Service Mesh Basics", False),
    ("github-actions", "Delivery", "Advanced", "Code Quality Gates with SonarQube; Jenkins and Other CI Tools", False),
]
for name, chap, level, titles, front in GAPS:
    data = course(name)
    add(data, chap, level, titles, front)
    renumber(data)
    save(f"courses/{name}/course.json", data)

# ---- missing courses
NEW = {
    "web-fundamentals": ("Web and Networking Fundamentals", "HTTP, TLS, DNS and the infrastructure every backend request travels through.", [
        ("How the Web Works", "Beginner", "What Happens When You Call an API; TCP/IP, Ports and Sockets; DNS Resolution; HTTP Methods, Status Codes and Headers"),
        ("HTTP in Depth", "Intermediate", "HTTPS and the TLS Handshake; Cookies, Sessions and Tokens; HTTP Caching; HTTP/1.1, HTTP/2 and HTTP/3"),
        ("Infrastructure", "Intermediate", "Reverse Proxies with Nginx; Load Balancers; CDNs; REST vs GraphQL vs gRPC vs WebSockets"),
    ]),
    "linux": ("Linux for Backend Developers", "The command line skills needed to run and debug Java services on servers and in containers.", [
        ("Shell Basics", "Beginner", "The Filesystem and Navigation; Users and Permissions; Pipes, Redirection and Text Processing"),
        ("Running Services", "Intermediate", "Processes and Signals; systemd Services; Logs and journalctl; SSH and Remote Work"),
        ("Debugging", "Advanced", "CPU, Memory and Disk Troubleshooting; Network Troubleshooting; Shell Scripting for Automation"),
    ]),
    "aws": ("AWS and Infrastructure for Java", "The cloud services a Java backend developer meets, plus infrastructure as code.", [
        ("Foundations", "Beginner", "Cloud Concepts, Regions and Availability Zones; IAM Users, Roles and Policies; VPC Networking"),
        ("Compute and Storage", "Intermediate", "EC2 and Auto Scaling; S3 with the AWS SDK for Java; RDS and DynamoDB; SQS and SNS"),
        ("Serverless and Containers", "Advanced", "AWS Lambda with Java and SnapStart; Running Containers on ECS and EKS"),
        ("Operating in the Cloud", "Advanced", "CloudWatch Logs, Metrics and Alarms; Secrets Manager and Parameter Store; Infrastructure as Code with Terraform; Cost and the Well-Architected Basics"),
    ]),
}
index = load("courses/index.json")
for name, (title, description, chapters) in NEW.items():
    if os.path.exists(f"courses/{name}/course.json"):
        continue
    data = {"slug": name, "title": title, "description": description, "chapters": [{"number": 0, "title": "Welcome", "lessons": [
        {"slug": "course-roadmap", "title": "Course Roadmap", "difficulty": "Beginner", "special": "roadmap"}]}]}
    for chap, level, titles in chapters:
        add(data, chap, level, titles)
    renumber(data)
    os.makedirs(f"courses/{name}/lessons", exist_ok=True)
    save(f"courses/{name}/course.json", data)
    save(f"courses/{name}/written.json", [])
    index.append({"slug": name, "title": title, "description": description})

# ---- counts and written lists
total = 0
for entry in index:
    base = f"courses/{entry['slug']}"
    data = course(entry["slug"])
    slugs = [l["slug"] for c in data["chapters"] for l in c["lessons"]]
    assert len(slugs) == len(set(slugs)), f"duplicate lesson in {entry['slug']}"
    entry["chapters"], entry["lessons"] = len(data["chapters"]) - 1, len(slugs) - 1
    total += entry["lessons"]
    done = sorted(f[:-3] for f in os.listdir(f"{base}/lessons") if f.endswith(".md")) if os.path.isdir(f"{base}/lessons") else []
    save(f"{base}/written.json", done)
save("courses/index.json", index)
print(len(index), "courses,", total, "lessons")
