# Infrastructure as Code with Terraform

Your Java report service writes CSV files to Amazon S3. In development, you create a bucket—a named container for those files—in the AWS console, block public access, and paste the bucket name into the service configuration. The first report uploads successfully.

Production is harder. One engineer creates the bucket, another configures the service, and neither change tells the next on-call engineer what settings the bucket should have. When a teammate later reorganizes the infrastructure files, the question is no longer just “Will this work?” It is “Will this change replace the bucket that holds our reports?”

You write the bucket and its access settings in Terraform configuration: files that declare what should exist. Before changing AWS, Terraform produces a plan, a preview of the changes it proposes. The reviewer can now distinguish a file reorganization from a bucket replacement.

After an apply—the execution of a plan—Terraform records which real resources belong to those declarations. That record is called state. The next run uses it to recognize the production bucket, even if someone has changed a setting in the console since the last release.

**Infrastructure as code with Terraform is the practice of declaring infrastructure in versioned files, reviewing proposed changes before applying them, and using state to track which real resources those declarations manage.**

## Give Resources a Stable Identity

Start with the question that matters to the report service: how does Terraform know that this declaration refers to the bucket holding the existing reports? It does not search the AWS account for a matching name. It looks up a resource address, the name Terraform gives a particular managed instance, in state. That entry holds the identity and last recorded attributes of the corresponding AWS resource.

A module is a directory of Terraform configuration. The directory where you run Terraform is the root module. It can call a child module to group resources behind named inputs and outputs. In this lesson, the production root calls a child module named `report_storage`. Inside it, the declaration `resource "aws_s3_bucket" "this"` gets the address `module.report_storage.aws_s3_bucket.this`. The S3 bucket name and that address serve different purposes: AWS uses the bucket name; Terraform uses the address to find its state entry.

Terraform Core is the part of the command-line tool that reads configuration and coordinates changes. A provider is a separate program that knows how to read and change resources through a service API. The AWS provider knows how to work with S3; Core knows how to connect an S3 resource in configuration to an entry in state and order its changes relative to other resources.

```mermaid
flowchart LR
    C["Configuration"] --> T["Terraform Core"]
    S["State snapshot"] --> T
    A["Live AWS settings"] --> P["AWS provider"]
    P --> T
    T --> R["Proposed plan"]
```

1. **Configuration** tells **Terraform Core** which resources and settings you want.
2. The **State snapshot** tells **Terraform Core** which real resources it already manages and what it last recorded for them.
3. **Live AWS settings** give the **AWS provider** the current values for the resources it reads.
4. The **AWS provider** returns those observations to **Terraform Core**, so the comparison does not rely solely on yesterday’s state.
5. **Terraform Core** produces the **Proposed plan**. Review it for changes to resource identity as well as changes to settings.

The difference between a live setting and what your configuration expects is called drift. If someone changes a bucket’s access settings in the console, a normal plan can detect the difference and propose restoring the configured values. If you rename a Terraform resource address without recording the move, the problem is different: the old address is gone from configuration, and the new address has no state entry. Terraform can propose destroying one resource and creating another even though both declarations name the same bucket.

Use a child module when its resources share a lifecycle or when you want callers to use a small, consistent interface. Here, the bucket and its public access block belong together. A generic storage module with switches for every possible S3 feature would make the production plan harder to reason about. If a resource has one caller and no useful interface to hide, leaving it in the root is often clearer.

**Key points**
- An AWS name identifies a resource to AWS; a Terraform address identifies its binding in state.
- A normal plan compares configuration with refreshed observations of managed resources.
- Group resources in a module when they belong together, not just to shorten a file.

## Build the Root and the Module

This example assumes an existing Spring Boot report service and a separate S3 bucket for Terraform state. A backend is where Terraform stores state. Provision the state bucket independently, with versioning, public access blocked, and restricted access. The report-storage root cannot create its own backend bucket on the first run: Terraform needs that bucket during initialization, before it can plan the resources in the root.

Put the following in `infra/main.tf`. The root configures the AWS region and expected provider account ID, calls the storage module, and exposes one output for deployment. The provider’s account check helps catch a runner using credentials for the wrong AWS account. It does not check where the backend stores state; backend configuration and permissions are separate.

```hcl
terraform {
  required_version = ">= 1.10, < 2.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }

  backend "s3" {}
}

variable "aws_account_id" {
  type = string
}

variable "report_bucket_name" {
  type = string
}

provider "aws" {
  region              = "us-east-1"
  allowed_account_ids = [var.aws_account_id]
}

module "report_storage" {
  source      = "./modules/report-storage"
  bucket_name = var.report_bucket_name
}

output "report_bucket" {
  value = module.report_storage.bucket_name
}
```

In `infra/modules/report-storage/main.tf`, declare the bucket and its public access block. The block controls public access settings; it does not grant the Java service permission to write. Grant the workload that permission through its own AWS Identity and Access Management (IAM) role, scoped to the `reports/` object prefix in the report bucket.

```hcl
terraform {
  required_providers {
    aws = {
      source = "hashicorp/aws"
    }
  }
}

variable "bucket_name" {
  type = string
}

resource "aws_s3_bucket" "this" {
  bucket = var.bucket_name
}

resource "aws_s3_bucket_public_access_block" "this" {
  bucket = aws_s3_bucket.this.id # This reference orders the two operations.

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

output "bucket_name" {
  value = aws_s3_bucket.this.bucket
}
```

Keep the example’s environment values in `infra/env/prod.tfvars` and the backend settings in `infra/env/prod.s3.tfbackend`. Replace the example account ID and bucket names with your own. The backend bucket must already exist; the report bucket name must be available for a fresh deployment. The backend key is the S3 object name for the state snapshot, not the name of a resource managed by this module. The file contains no credentials.

```hcl
aws_account_id     = "123456789012"
report_bucket_name = "acme-reports-123456789012-prod"
```

```hcl
bucket       = "acme-terraform-state-123456789012"
key          = "reports/prod/terraform.tfstate"
region       = "us-east-1"
encrypt      = true
use_lockfile = true # Coordinate Terraform runs using this state key.
```

```mermaid
flowchart LR
    R["Production root"] --> M["Report storage module"]
    M --> B["Report bucket"]
    B --> P["Public access block"]
    B --> O["Bucket name output"]
    O --> D["Release job"]
    D --> J["Java report service"]
```

1. The **Production root** passes the production bucket name to the **Report storage module**.
2. The **Report storage module** declares the **Report bucket** as a managed resource.
3. The **Public access block** references the **Report bucket**. Terraform uses that reference to order creation.
4. The **Bucket name output** exposes the name from the **Report bucket** without exposing the rest of the module.
5. The **Release job** reads the **Bucket name output** only after apply succeeds. Knowing the name does not prove the access block was configured successfully.
6. The **Release job** passes that name to the **Java report service**. The running service does not need access to Terraform state.

In the existing application, add the AWS SDK for Java v2 S3 dependency, `software.amazon.awssdk:s3`. Keep one `S3Client` for the lifetime of the application. Its default region and credential providers use the deployment environment; the service does not carry Terraform’s credentials.

```java
package com.example.reports;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import software.amazon.awssdk.services.s3.S3Client;

@Configuration(proxyBeanMethods = false)
public class ReportArchiveConfiguration {

    @Bean(destroyMethod = "close")
    S3Client s3Client() {
        return S3Client.create();
    }
}
```

```java
package com.example.reports;

import java.util.UUID;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import software.amazon.awssdk.core.sync.RequestBody;
import software.amazon.awssdk.services.s3.S3Client;
import software.amazon.awssdk.services.s3.model.PutObjectRequest;

@Component
public final class ReportArchive {

    private final S3Client s3;
    private final String bucketName;

    public ReportArchive(S3Client s3, @Value("${reports.bucket}") String bucketName) {
        this.s3 = s3;
        this.bucketName = bucketName;
    }

    public void store(UUID reportId, String csv) {
        var request = PutObjectRequest.builder()
                .bucket(bucketName)
                .key("reports/" + reportId + ".csv")
                .contentType("text/csv")
                .build();

        s3.putObject(request, RequestBody.fromString(csv));
    }
}
```

Set the `reports.bucket` property in `application.yml`. The deployment supplies `REPORT_BUCKET` and configures the workload’s AWS region and role. The output gives Java a destination; it does not give Java authority to use that destination.

```yaml
reports:
  bucket: "${REPORT_BUCKET}"
```

**Key points**
- Provision the state backend separately from the resources that use it.
- Reference a resource attribute when one operation depends on another.
- Pass the bucket name to Java, not backend access or deployment credentials.

## Under the Hood

The line `bucket = aws_s3_bucket.this.id` looks like a string assignment. To Terraform, it also means the public access block needs a value from another resource instance. Follow that reference from initialization through apply.

```mermaid
sequenceDiagram
    participant O as Operator
    participant T as Core
    participant B as Backend
    participant P as Provider
    participant A as AWS

    O->>T: Plan and save
    T->>B: Lock and read state
    opt Resource already in state
        T->>P: ReadResource
        P->>A: Read resource settings
        A-->>P: Current settings
        P-->>T: Observed resource state
    end
    T->>P: PlanResourceChange with proposed new state
    P-->>T: Planned resource state
    T->>B: Release lock
    T-->>O: Saved plan ready
    O->>T: Apply saved plan
    T->>B: Lock and check state
    T->>P: ApplyResourceChange
    P->>A: Send resource API request
    A-->>P: Operation result
    P-->>T: Updated resource state
    T->>B: Persist state and unlock
    T-->>O: Apply result
```

1. The **Operator** asks **Core** to make and save a plan. This does not request changes to the report bucket.
2. **Core** acquires the **Backend** lock and reads the state snapshot. That snapshot tells Core which real resources it can look up.
3. For a resource already in state, **Core** sends `ReadResource` to the **Provider**. The **Provider** reads settings from **AWS**, receives current values, and returns the observed resource state to **Core**. A new resource with no binding has nothing to refresh.
4. **Core** sends `PlanResourceChange` to the **Provider**, including the proposed new state. The **Provider** returns planned state and can identify attributes whose changes require replacement. **Core** uses that response to assemble the plan.
5. **Core** releases the **Backend** lock and reports to the **Operator** that the saved plan is ready. No lock is held while a human reviews it.
6. The **Operator** submits the saved plan. **Core** locks the **Backend** again and checks that the saved plan still matches the relevant state snapshot.
7. **Core** sends `ApplyResourceChange` to the **Provider** as a resource becomes ready. The **Provider** calls **AWS**, receives the result, and returns updated resource state to **Core**. This exchange repeats for subsequent changes; the access block waits for the bucket.
8. **Core** persists the resulting state to the **Backend** and releases the lock when the operation finishes normally. It returns the apply result to the **Operator**. Only the successful path is shown.

### Initialization builds the working directory

`terraform init` configures the S3 backend from the supplied backend file, resolves the child module from its local directory, and selects and installs the AWS provider. It also creates or updates `.terraform.lock.hcl`, the dependency lock file that records the selected provider version and package checksums. Commit that file so another runner uses the same provider selection. It is not the state lock, and it does not pin the Terraform executable; choose the same CLI build for plan and apply.

When Core needs the provider, it runs it as a separate process and exchanges requests over the Terraform plugin protocol. `GetProviderSchema` supplies definitions for supported resources and their attributes. Core can then work with the shape of an `aws_s3_bucket` without implementing S3 operations itself. The Java process starts on its own schedule and takes no part in initialization, planning, or apply.

### Planning builds dependencies and compares values

Core builds a dependency graph: a set of operations linked by prerequisites. The reference to `aws_s3_bucket.this.id` creates a dependency from the public access block to the bucket. A second bucket with no connecting reference could proceed independently. Changing the order of the declarations in the file would not create an ordering rule. Use an explicit `depends_on` only when a real prerequisite is not visible from the expressions.

The state snapshot associates resource addresses with recorded values and provider information. During a normal plan, Core uses the provider’s reads to update its view of existing objects before comparing them with configuration. A value the provider cannot determine before apply can remain unknown in the plan. That is how Core can plan a dependent resource without inventing a value for one of its inputs.

A saved plan is more than the text printed in the terminal. It carries the information Core needs to apply the reviewed changes, including configuration, input values, and state data. A later apply that advances the stored state can make that plan stale. A console edit that does not advance Terraform state is different: a saved-plan apply is not a second planning pass and does not guarantee detection of every intervening AWS change.

### Applying walks the graph

Core schedules ready operations up to its concurrency limit. When the provider creates the report bucket, it issues an S3 `CreateBucket` request. Once the bucket operation completes, its result lets Core schedule the dependent operation, for which the provider can call `PutPublicAccessBlock`. The access block was a separate declaration because it is a separate managed operation, not a field automatically attached to the bucket creation.

The backend and the provider have separate responsibilities even though both talk to S3. The backend writes state and coordinates access to it; the provider changes the report bucket. Neither holds a transaction open across those calls. If AWS creates the bucket and rejects the access block, AWS does not undo the bucket creation. The state lock serializes Terraform runs that honor the same lock. It does not stop a writer that bypasses the lock or make several AWS requests atomic.

### See It Yourself

Use sandbox credentials and a fresh checkout. In `infra/env/sandbox.tfvars`, set the sandbox account ID and report bucket name. In `infra/env/sandbox.s3.tfbackend`, point to a preprovisioned sandbox state bucket and state key. From `infra`, initialize that backend, print the dependency graph, and run a diagnostic plan. Find the bucket and public access block in the graph and follow their dependency. In the log, look for provider startup and resource reads; a new bucket has no existing managed bucket to refresh.

```bash
terraform init -input=false -backend-config=env/sandbox.s3.tfbackend
terraform graph

TF_LOG=DEBUG TF_LOG_PATH=./terraform-debug.log \
  terraform plan -input=false -var-file=env/sandbox.tfvars
```

Keep the debug log private. Diagnostic output can contain sensitive configuration or service data. Use the trace to investigate a specific run, not as a permanent setting on every release job.

**Key points**
- Core builds the graph and coordinates state; the provider implements AWS operations.
- A resource reference carries both a value and a dependency.
- Plan and apply take separate locks; approval does not reserve the infrastructure.
- An apply can leave completed AWS changes in place after a later operation fails.

## Operate State and Changes Safely

A state boundary is the set of resources managed together in one state snapshot. Choose it by ownership, permissions, and change lifecycle. Keep the production report bucket in a different state from a development bucket and from unrelated platform resources. One giant state couples unrelated releases through the same lock and gives anyone who needs that snapshot access to more data. Splitting every resource into its own state creates the opposite cost: more pipelines and explicit coordination for changes that belong together.

With this S3 backend, the lock is a separate object at `reports/prod/terraform.tfstate.tflock`. The backend tries to create it conditionally so a second writer cannot successfully take an existing lock. Give the Terraform runner the required access to the state object and permission to read, create, and delete the lock object. Restrict those permissions to the intended paths. S3 versioning retains older snapshots for recovery, but access to those versions is sensitive too.

```mermaid
flowchart LR
    A["Apply job A"] -->|Acquires first| L["State lock"]
    B["Apply job B"] -->|Lock held, positive timeout| W["Retry lock acquisition"]
    B -->|Lock held, default zero timeout| F["Apply exits without lock"]
    W -->|Acquires before timeout| L
    W -->|Timeout expires| F
    L -->|Holder checks current state| S["State snapshot"]
```

1. **Apply job A** acquires the **State lock** and checks its saved plan against current state before making changes.
2. While A holds the lock, **Apply job B** retries acquisition only if configured with a positive `-lock-timeout`, such as `5m`. With the default `0s`, it exits on contention instead of waiting.
3. When **Apply job A** releases the lock, **Apply job B** can acquire it if its wait has not timed out.
4. If B acquires the lock, it checks its saved plan against the current **State snapshot** before making changes. If job A advanced state after job B saved its plan, job B needs a new plan and review.

Do not disable locking to get past a busy release. The wrong command below can let two processes make changes based on the same old snapshot. The right command allows a bounded wait and still requires Terraform to acquire the lock.

```bash
# Wrong: an illustration, not a recovery command.
terraform apply -lock=false tfplan
```

```bash
terraform apply -input=false -lock-timeout=5m tfplan # Wait for the state lock.
```

If a process dies and leaves a lock, first identify the owning run and confirm it can no longer write. Look at the runner and the backend, not just the age of the lock. Also distinguish lock contention from provider throttling: a longer lock timeout does not fix AWS API quotas. If independent graph operations are overwhelming an API, you can lower Terraform’s graph concurrency with `-parallelism=4`. That limits concurrent graph operations, not the exact number of HTTP requests a provider may issue.

Treat state and saved plans as sensitive artifacts. Marking an output `sensitive` hides it in some displays; it does not remove its value from state or from saved plans. Encryption at rest does not replace access controls on reads. Keep `.terraform/`, local state copies, plan files, and debug logs out of Git. Store a production plan only where the reviewers and apply job can access it, and keep it no longer than your release process requires.

### Move an address without replacing the bucket

Suppose the previous configuration declared both resources directly in the root. The wrong refactor is to delete those declarations and add the child module without telling Terraform where the state entries went. Instead, add `infra/moved.tf` in the same change as the refactor. A `moved` block maps an old resource address to a new one.

```hcl
moved {
  from = aws_s3_bucket.reports
  to   = module.report_storage.aws_s3_bucket.this
}

moved {
  from = aws_s3_bucket_public_access_block.reports
  to   = module.report_storage.aws_s3_bucket_public_access_block.this
}
```

Review the result. For a pure move, expect both bindings to move without a bucket create or destroy. A move does not suppress changes to resource arguments, so a plan can show both a move and a real update. Keep the move declarations while there are environments that may still apply the refactor from the old addresses.

**Key points**
- Separate state by ownership and lifecycle, and keep its read permissions narrow.
- Wait for the lock or investigate its owner; do not bypass it.
- Use `moved` blocks to preserve resource identity when reorganizing configuration.
- Review plans and state as sensitive data, even when terminal output hides a value.

## What Terraform Is NOT

```mermaid
flowchart LR
    A["Bucket creation succeeds"] --> B["Access block write fails"]
    B --> C["Apply reports failure"]
    C --> D["Inspect AWS and state"]
    D --> E["Correct cause and replan"]
```

1. **Bucket creation succeeds**, so a real bucket now exists even though the apply has not finished.
2. **Access block write fails**, for example because the runner lacks permission for that operation.
3. **Apply reports failure**. The failure reports an incomplete operation, not a rollback of the bucket creation.
4. **Inspect AWS and state** to find which operations completed and which resource bindings were recorded.
5. **Correct cause and replan** from the observed situation. Review the new plan before making any further changes.

### Not a transaction

An apply is not all-or-nothing. Terraform can record completed changes even when a later operation fails. If the backend write itself fails, however, AWS may have accepted a change that is not reflected in the remote snapshot. Before rerunning, compare the state addresses with what exists in the intended account. For this example, use the bucket name from the environment file, not an output that the failed release never published.

```bash
terraform state list

aws s3api head-bucket \
  --bucket acme-reports-123456789012-prod \
  --expected-bucket-owner 123456789012
```

An access error from the second command is not proof the bucket is absent. Verify with an identity authorized to inspect it. If the bucket exists and the correct state has no binding for it, work out why before asking Terraform to create it again. Restoring an older snapshot is also not a rollback: it changes Terraform’s record, not AWS.

### Not an inventory of your AWS account

Terraform does not automatically adopt a bucket that someone created in the console. To take ownership of that bucket, declare its intended configuration and use an `import` block. Import binds an existing provider object to a resource address. It is different from `moved`, which changes the address of a binding that is already in state.

```hcl
import {
  to = module.report_storage.aws_s3_bucket.this
  id = "acme-reports-123456789012-prod"
}
```

This is an alternative for an existing bucket, not an extra step in the fresh deployment. Verify the exact bucket and account, confirm no other state already manages it, and review the resulting plan. The import can appear alongside changes that bring the resource into line with configuration. The example binds the bucket only; if you also intend to adopt an existing public access block, review and manage that binding separately.

### Not a Java deployment or scaling loop

Terraform should not run when someone requests a report. It prepares infrastructure on a release or operations timescale. The service uses that infrastructure on a request timescale. A report upload that fails because the workload role lacks `s3:PutObject` calls for checking that role and the application error, not running Terraform from the Java process.

Likewise, rolling out a new report format should not require permission to change the bucket. Share the bucket name through release configuration, and leave application releases independent when infrastructure is unchanged. That separation lets you ship a Java fix while a separate infrastructure change waits for review.

**Key points**
- A failed apply can leave real infrastructure changes that you must reconcile.
- Import adopts an existing resource; a move preserves a binding Terraform already owns.
- Keep Terraform out of the Java request path and routine application rollouts.

## Putting It All Together

For the production report service, the release process should answer three questions: which source revision produced the plan, which runner may apply it, and how does the bucket name reach Java? Keep those answers explicit across the handoff.

```mermaid
flowchart LR
    C["Reviewed commit"] --> P["Plan job"]
    P --> R["Plan approval"]
    R --> A["Apply job"]
    A --> E["Release configuration"]
    E --> J["Java report service"]
```

1. The **Reviewed commit** contains the module, production settings, and provider dependency lock file.
2. The **Plan job** initializes the production backend and creates a saved plan from that commit.
3. **Plan approval** reviews the actual operations in that plan, not just the source diff.
4. The **Apply job** takes the approved plan from that same run, verifies its provenance, and applies it against the same production state.
5. **Release configuration** receives the bucket name only after the **Apply job** succeeds.
6. The **Java report service** starts with that name and uses its own workload role to write report objects.

On the first setup, run `terraform init -backend-config=env/prod.s3.tfbackend` from `infra` and commit the generated `.terraform.lock.hcl`. In subsequent release runs, initialize with that dependency lock file in read-only mode. The plan job uses an authenticated identity that can inspect the resources and use the backend lock. It does not need permission to create the report bucket just to propose creating it.

```bash
cd infra
terraform fmt -check -recursive
terraform init -input=false -lockfile=readonly \
  -backend-config=env/prod.s3.tfbackend
terraform validate
terraform plan -input=false -lock-timeout=5m \
  -var-file=env/prod.tfvars -out=tfplan
terraform show -no-color tfplan
```

Run the `show` command only where its output is restricted to authorized reviewers. For a fresh deployment, look for creation of the bucket and its access block. For a pure module refactor, look for address moves and no bucket replacement. An unexpected destroy or replacement is a reason to stop and understand the plan, even when the configuration passed validation.

The apply job checks out the same commit, uses the same Terraform CLI release and provider selection, and receives the exact approved `tfplan` in its `infra` directory. It authenticates as the authorized production apply identity. Running plain `terraform apply` here is the wrong handoff: it makes a fresh plan rather than using the reviewed one.

```bash
set -e
cd infra
terraform init -input=false -lockfile=readonly \
  -backend-config=env/prod.s3.tfbackend
terraform apply -input=false -lock-timeout=5m tfplan # Apply the approved file.
REPORT_BUCKET="$(terraform output -raw report_bucket)"
export REPORT_BUCKET
```

Pass `REPORT_BUCKET` through the deployment system to the running service; exporting it in the job shell alone does not configure a separate process or cluster. If apply fails or refuses a stale plan, stop the handoff. The next step is to inspect the state of the change and, if necessary, produce a new plan for review. This gates release on a successful apply and takes the bucket name from Terraform state. It does not independently verify the live bucket.

**Key points**
- Review the operations in the saved plan, then apply that exact artifact.
- Stop on unexpected replacement, stale state, or partial failure.
- Publish the bucket name only after successful apply; keep runtime and infrastructure permissions separate.
