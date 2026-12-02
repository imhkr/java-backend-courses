# IAM Users, Roles and Policies

Your team deploys a Java service that reads invoice PDFs from Amazon S3. It works on your laptop, where you signed in with your own AWS account permissions. In production, the same call fails: the service has no AWS credentials, the values it needs to prove its identity when it sends a request.

A teammate creates a permanent access key and puts it in the deployment configuration. The service starts working, but the key can also delete invoices. If someone copies it from the deployment configuration, they can use it from another machine. Now a read-only feature depends on a secret that grants write access and has no automatic expiry.

You replace that key with an AWS role for the service. A role is an identity that an authorized person, service, or application can use temporarily. The deployment platform supplies short-lived credentials for the role and makes fresh credentials available before the old ones expire.

You then give the role a policy, a document that describes what is allowed or denied. The service can read objects under `invoices/` in one bucket. It cannot delete them, read another folder, or list the bucket. The Java code still makes the same S3 call; what changed is who makes the call and what that identity can do.

**AWS Identity and Access Management (IAM) is the AWS service for defining who can act in an AWS account and controlling which actions those identities can perform on which resources.**

## The Identity, the Rules, and the Request

**Authentication** answers “Who sent this request?” **Authorization** answers “May that identity perform this action on this resource?” A valid access key can identify the caller, but it does not entitle the caller to read an invoice. Keeping these questions separate makes failures much easier to diagnose.

AWS calls an identity that can make a request a **principal**. An IAM user is an identity you create in an AWS account. It can have long-lived credentials, such as an access key that stays valid until you disable or delete it. Do not create IAM users for each deployment or share one user's key among developers. For people, prefer a company sign-in that grants temporary AWS access, such as AWS IAM Identity Center. Keep IAM users for cases that cannot use temporary access.

A role has no permanent access key. To **assume a role** is to obtain temporary credentials and act as that role for a limited time. That period is a **session**. A role's **trust policy** says who can assume it. Its **permissions policy** says what the resulting session is allowed to do. Adding a service to the trust policy does not give that service access to your invoice bucket. Granting S3 permissions does not let anyone assume the role.

```mermaid
flowchart LR
    Service["EC2 service"] --> Trust["Role trust policy"]
    Trust --> Session["Role session"]
    Session --> Request["Read invoice request"]
    Request --> Check["Permissions check"]
    Check -->|Allowed| Object["Invoice object"]
    Check -->|Denied| Failure["Access denied"]
```
1. The **EC2 service**, which runs virtual machines in AWS, is named in the **Role trust policy** as a service that can assume the role.
2. The **Role trust policy** lets EC2 obtain a **Role session** when the role is configured for the instance. It does not grant access to invoices.
3. The Java application uses credentials for the **Role session** to identify itself on the **Read invoice request**.
4. The **Read invoice request** reaches S3, where the **Permissions check** considers the requested action, the resource, and any applicable policy restrictions.
5. If the check allows the read, S3 returns the **Invoice object**. If an applicable rule denies the read or no applicable rule grants it, S3 returns **Access denied**.

A **resource** is the AWS entity an action operates on. For a read, that is the S3 object, not the bucket that contains it. An **Amazon Resource Name (ARN)** identifies an AWS resource in a policy. These two ARNs refer to different things:

- `arn:aws:s3:::acme-course-billing-docs` identifies the bucket.
- `arn:aws:s3:::acme-course-billing-docs/invoices/2026/0042.pdf` identifies one object in the bucket.

An S3 **object key** is the object's name, such as `invoices/2026/0042.pdf`. The slash is part of the name; S3 does not need a directory called `invoices` to exist. A **prefix** is the beginning of a key. You can use the prefix `invoices/` to scope access to keys that start with those characters, including keys with more slashes after the prefix.

This is **least privilege**: grant only the actions on the resources needed for the job. For the invoice reader, start with `s3:GetObject` on the invoice prefix. If a different job needs to upload PDFs, give that job a different role. Otherwise, the reader gets write access just because another process needs it.

**Key points**
- An IAM user can have permanent credentials; a role is used through temporary sessions.
- A trust policy governs role assumption; a permissions policy governs what the caller can do.
- Match an AWS action to the right resource: an S3 bucket and an S3 object have different ARNs.

## Give a Java Service Read-Only Access

Suppose the billing service runs on an EC2 instance. The **instance profile** is the AWS object that makes an IAM role available to an EC2 instance. Create a role named `billing-invoice-reader`, give it the following trust policy, and associate it with the instance through an instance profile. Use your own bucket name wherever the example uses `acme-course-billing-docs`.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "Service": "ec2.amazonaws.com"
      },
      "Action": "sts:AssumeRole"
    }
  ]
}
```

`Version` selects the policy language version; it is not the date you created the policy. The `Statement` element contains one or more rules. Here it is an array containing one rule. This rule names `ec2.amazonaws.com` as the trusted `Principal` and allows `sts:AssumeRole`, the action for obtaining role credentials through AWS Security Token Service (STS). The policy is attached to the role it governs, so it does not need a `Resource` field. The deployment identity must also be authorized to pass the role to EC2 with `iam:PassRole`; the application role itself does not need that permission.

Attach this separate permissions policy to `billing-invoice-reader`. This is an **identity-based policy**: it is attached to the identity that gets the permissions. Unlike a trust policy, it does not name a `Principal` in the statement. Attaching it to the role identifies who gets the grant.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ReadInvoiceObjects",
      "Effect": "Allow",
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::acme-course-billing-docs/invoices/*"
    }
  ]
}
```

`Sid` gives the statement a readable name. `Effect`, `Action`, and `Resource` grant the named operation on matching objects. The wildcard `*` matches the rest of the key after `invoices/`. The statement does not grant `s3:ListBucket`, nor does it grant `s3:PutObject` or `s3:DeleteObject`. That is a property of this grant, not a guarantee about other policies you might attach later. This example assumes the bucket and role are in the same AWS account, with no additional restrictions or customer-managed encryption key to authorize.

```mermaid
flowchart LR
    Role["billing-invoice-reader"] --> Grant["ReadInvoiceObjects"]
    Grant -->|GetObject| Invoices["invoices/0042.pdf"]
    Grant -->|No match| Reports["reports/summary.pdf"]
    Grant -->|No match| Listing["ListBucket"]
```
1. The **billing-invoice-reader** role receives the **ReadInvoiceObjects** statement when you attach the permissions policy.
2. **ReadInvoiceObjects** matches `GetObject` on **invoices/0042.pdf** because both the action and object ARN match.
3. **ReadInvoiceObjects** does not match a read of **reports/summary.pdf** because the object's key starts with the wrong prefix.
4. **ReadInvoiceObjects** does not match **ListBucket** because listing is a different action and operates on the bucket, not an invoice object.

For Java, import the AWS SDK for Java v2 `software.amazon.awssdk:bom` in your Maven dependency management and add `software.amazon.awssdk:s3` as a dependency. A **bill of materials (BOM)** keeps related SDK modules on the same release. In a Spring Boot application, configure the bucket and its AWS Region, the geographic area where the bucket was created. The Region and bucket name are configuration, not credentials.

```yaml
aws:
  invoices:
    region: eu-west-1
    bucket: acme-course-billing-docs
```

Put those values in `src/main/resources/application.yml`. Define an `S3Client` bean in a package your application scans. Omitting a credentials provider is intentional: the SDK uses its default search order for credentials. Spring closes this client when the application context shuts down.

```java
package com.example.billing;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import software.amazon.awssdk.regions.Region;
import software.amazon.awssdk.services.s3.S3Client;

@Configuration(proxyBeanMethods = false)
public class InvoiceStorageConfiguration {

    @Bean(destroyMethod = "close")
    S3Client invoiceS3Client(@Value("${aws.invoices.region}") String region) {
        return S3Client.builder()
                .region(Region.of(region))
                .build(); // Use the SDK's default credential provider chain.
    }
}
```

Inject the client instead of constructing one per read. The service accepts a known invoice number and derives the key rather than taking an arbitrary S3 path from the caller. This method returns a complete PDF in memory, so use it only when the invoice generation process enforces a small file limit. Larger downloads need a streaming design.

```java
package com.example.billing;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;
import software.amazon.awssdk.services.s3.S3Client;

@Service
public class InvoiceReader {

    private final S3Client s3Client;
    private final String bucket;

    public InvoiceReader(
            S3Client s3Client,
            @Value("${aws.invoices.bucket}") String bucket) {
        this.s3Client = s3Client;
        this.bucket = bucket;
    }

    public byte[] readPdf(String invoiceNumber) {
        if (invoiceNumber == null || !invoiceNumber.matches("[0-9]{4}")) {
            throw new IllegalArgumentException("Expected a four-digit invoice number");
        }

        String objectKey = "invoices/" + invoiceNumber + ".pdf";
        return s3Client.getObjectAsBytes(request -> request
                .bucket(bucket)
                .key(objectKey))
                .asByteArray();
    }
}
```

The four-digit check fixes the shape of the key; it does not prove the caller owns the invoice. A controller calling `readPdf` must first check whether the signed-in customer can access that invoice. AWS sees the service's role, not the customer's identity in your application.

**Key points**
- Put role trust and application permissions in separate policies.
- Grant `s3:GetObject` on the object path; do not add bucket listing just to read a known key.
- Keep the Region and bucket in configuration, and let the SDK obtain credentials at run time.

## Under the Hood

At startup, Spring builds one `S3Client` from `InvoiceStorageConfiguration` and injects it into `InvoiceReader`. The client records the Region and uses `DefaultCredentialsProvider` when you do not specify another provider. Building the client is not a test of AWS access. The service can start successfully and still fail when it first tries to resolve credentials or read an object.

When an application thread calls `readPdf("0042")`, `getObjectAsBytes` builds a `GetObjectRequest` for the bucket and key and runs a synchronous operation. The calling thread waits for a response. Before sending the request, the SDK needs the credentials it will use to sign it.

```mermaid
sequenceDiagram
    participant App as InvoiceReader
    participant SDK as S3 client
    participant Creds as Default provider
    participant IMDS as EC2 metadata
    participant Store as S3
    App->>SDK: getObjectAsBytes
    SDK->>Creds: Resolve credentials
    Creds->>IMDS: Fetch role credentials
    IMDS-->>Creds: Temporary credentials
    Creds-->>SDK: Credentials for signing
    SDK->>Store: Signed GetObject
    Store-->>SDK: Object bytes or error
    SDK-->>App: Response bytes or exception
```
1. **InvoiceReader** calls `getObjectAsBytes` on the **S3 client**, specifying the invoice bucket and key.
2. The **S3 client** asks the **Default provider** for credentials to authenticate the request. On the initial lookup the chain tries its sources in order. By default, subsequent lookups reuse the last successful provider.
3. On this EC2 instance, assuming no earlier source supplies credentials and no valid credentials are cached for reuse, the **Default provider** fetches role credentials from **EC2 metadata**.
4. **EC2 metadata** returns temporary credentials for the instance's role. The SDK can reuse them while they remain valid instead of fetching them for every invoice.
5. The **Default provider** passes credentials to the **S3 client** so the client can sign the request.
6. The **S3 client** sends a signed `GetObject` request to **S3** for the specified bucket and key.
7. **S3** verifies the caller and evaluates the applicable policies. It sends object bytes if the operation succeeds or an error if it fails.
8. The **S3 client** returns response bytes to **InvoiceReader** on success or throws an exception on failure. `InvoiceReader` converts the response bytes to a `byte[]`.

`DefaultCredentialsProvider` uses a chain, an ordered list of credential sources. It checks Java system properties, then environment variables, then web identity credentials, then shared AWS profiles, then container credentials, and finally EC2 instance profile credentials. Web identity uses a token issued by a trusted identity provider to obtain temporary AWS credentials. A shared profile is a named configuration used by AWS tools and SDKs. The chain is a search for credentials, not a search for permission: if an earlier provider supplies credentials and S3 denies their use, the SDK does not go back and try the next identity.

For the EC2 path, `InstanceProfileCredentialsProvider` retrieves credentials from the Instance Metadata Service (IMDS), an endpoint available to software on the instance. When IMDSv2 is required, the SDK first obtains a metadata session token and includes it in its metadata requests. That token grants access to the metadata endpoint; it is not the AWS **session token** that comes back with the temporary credentials. The AWS credentials contain an access key ID, a secret access key, a session token, and an expiration time. EC2 makes replacement credentials available, and the provider retrieves fresh ones when needed. Your code does not call STS for each invoice and should not copy the current credentials out of the provider into a permanent configuration value.

For this regional S3 request, the SDK uses **AWS Signature Version 4**, a protocol for proving that the caller holds the secret key and for binding the signature to the request. The SDK builds a normalized representation of the request, called a **canonical request**, from values such as the HTTP method, path, and signed headers. It uses the secret access key to compute the signature and sends the signature, access key ID, and AWS session token over HTTPS. The secret access key itself is not sent to S3.

Once S3 authenticates the request, AWS evaluates authorization with the role session, `s3:GetObject`, the object ARN, and other relevant request attributes. An **implicit deny** means no applicable policy grants access. An **explicit deny** is a matching `Deny` statement, and it takes precedence over an `Allow`. In this same-account example, the role's matching `Allow` is enough if no other applicable control blocks it. S3 authorizes the request at run time, not when Spring builds the client or when EC2 obtains credentials.

### See It Yourself

On a test EC2 instance with the invoice role attached, use the AWS CLI to inspect the caller and check access without downloading the entire PDF. Populate the example bucket name with your own and use keys whose existence you have verified separately.

```bash
bucket=acme-course-billing-docs
region=eu-west-1
aws sts get-caller-identity --region "$region"
aws s3api head-object --region "$region" \
  --bucket "$bucket" --key invoices/0042.pdf
aws s3api head-object --region "$region" \
  --bucket "$bucket" --key reports/summary.pdf
```

The first command returns the caller's account, user ID, and ARN. For the EC2 role, look for `assumed-role/billing-invoice-reader/` in the ARN. `head-object` requests object metadata; for these ordinary requests, it requires `s3:GetObject`. With only the example grant, the invoice check can succeed, while the report check is denied. The CLI shows its own identity, so use an environment with the same credential configuration as the Java process. In particular, the CLI cannot see credentials passed to the JVM as system properties.

**Key points**
- Startup builds the client; the first AWS request can still fail on credential resolution or authorization.
- The SDK uses the first usable credentials it finds, signs the request, and leaves authorization to AWS.
- On EC2, let the credentials provider handle expiration and replacement; do not cache raw credentials yourself.

## Diagnose Production Failures Without Widening Access

Start with the operation that failed, not with the role you expected to be used. Record the AWS exception's HTTP status and request ID, the operation name, and a safe resource identifier. Do not log the access key, secret, session token, or authorization header. If object keys contain customer data, log a sanitized identifier that lets your team correlate the failure without exposing that data.

```mermaid
flowchart TD
    Failure["Invoice read fails"] --> Stage{"Where did it fail?"}
    Stage -->|Before AWS response| Provider["Check credential sources and connectivity"]
    Stage -->|AWS denies request| Identity["Confirm actual caller"]
    Identity --> Resource["Check action and object ARN"]
    Resource --> Rules["Check applicable restrictions"]
    Stage -->|Timeout| Load["Check request duration and concurrency"]
```
1. When **Invoice read fails**, use **Where did it fail?** to separate the error paths. A client exception with no AWS response is different from an AWS denial; a timeout calls for timing evidence.
2. For a failure **Before AWS response**, **Check credential sources and connectivity**. Check the SDK exception for missing or expired credentials, an unreachable metadata endpoint, or a connection failure.
3. When **AWS denies request**, **Confirm actual caller**. Compare the caller with the expected `billing-invoice-reader` session before changing its policy.
4. Once the caller is right, **Check action and object ARN**. For an invoice download, match `s3:GetObject` and the full object ARN, including `invoices/`.
5. If that grant matches, **Check applicable restrictions**. A bucket policy, a limit set by the organization, or a restriction on a customer-managed encryption key can still prevent the read.
6. For a **Timeout**, **Check request duration and concurrency**. Separate time spent acquiring credentials from time spent opening a connection, waiting for S3, or consuming the response.

A common deployment error is leaving old credentials in the environment. The following command forces the launched JVM to see an access key before it checks the instance profile. The shell variables stand for credentials already loaded elsewhere; they are not values to paste into a script.

```bash
# Wrong on EC2: these variables take precedence over the instance role.
AWS_ACCESS_KEY_ID="$LEGACY_ACCESS_KEY_ID" \
AWS_SECRET_ACCESS_KEY="$LEGACY_SECRET_ACCESS_KEY" \
java -jar target/billing.jar
```

Remove the injected credentials from the deployment definition. To check the expected behavior in a test shell on the instance, unset credential overrides before starting the application. Also check for credential-related JVM properties, web identity configuration, and shared profiles under the service account; unsetting environment variables does not disable those sources.

```bash
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
# Right on EC2: launch without exported static credentials.
java -jar target/billing.jar
```

If the correct role gets a `403`, read the policies rather than giving it `s3:*`. A **resource-based policy** is attached to a resource rather than to an identity; an S3 bucket policy is one example. A matching bucket-policy deny still wins. A **service control policy (SCP)** limits the permissions available in an AWS Organizations member account; it does not grant permission by itself. If the object is encrypted with a customer-managed AWS Key Management Service (KMS) key, the download also needs `kms:Decrypt` authorization for that key. Inspect the KMS key policy as well as the role's permissions when diagnosing that case.

A `403` is not always proof that an existing object is forbidden. If a requested object is missing and the caller does not have `s3:ListBucket`, S3 can return `403` rather than `404`. Check whether the producer actually wrote `invoices/0042.pdf` before changing any policy. If you need a reliable application-level distinction between “no invoice for this customer” and “storage failed,” use the billing system's own invoice record instead of interpreting every S3 denial as missing data.

Role changes and policy edits can take time to propagate. Verify a deployment with a real read from the runtime identity, rather than treating an accepted policy update as proof that the next request will succeed. Do not retry persistent authorization failures in a tight loop. If the service cannot obtain fresh temporary credentials, it may continue to work with cached credentials for a while and fail later when they expire. Test credential replacement, not just the first successful download.

IAM does not remove the cost of the download. A synchronous read occupies its calling thread until it finishes, and `getObjectAsBytes` buffers the object in memory. Under concurrent load, slow reads can tie up request threads and several buffered PDFs can increase memory pressure at the same time. Reuse the client, bound how many downloads run at once, and design for streaming if the objects no longer have a small, enforced upper limit. Broader IAM permissions will not fix a saturated connection pool or a metadata endpoint blocked by an instance configuration change.

**Key points**
- Check the credentials the process actually uses before editing the role it was supposed to use.
- A denial can come from a different policy than the one you changed; a missing key can also look like a `403`.
- Verify credential replacement and permission changes in the deployed environment; do not retry permanent denials.

## What IAM Is NOT

```mermaid
flowchart LR
    Control["Production controls"] --> Identity["IAM permissions"]
    Control --> Network["Network connectivity"]
    Control --> Customer["Customer authorization"]
    Control --> Secrets["Application secret storage"]
```
1. **Production controls** include several independent checks. Passing one does not mean the others are correct.
2. **IAM permissions** control what the AWS caller can do to AWS resources, such as fetching objects from the invoice prefix.
3. **Network connectivity** determines whether the Java service can reach the AWS endpoints it needs. IAM permission does not create that connection.
4. **Customer authorization** determines whether the signed-in customer may request a particular invoice. The service's IAM role does not know who owns the invoice.
5. **Application secret storage** holds secrets such as a password for an external billing provider. IAM can control access to a secret store, but the policy is not where the password belongs.

### Not a Network Route

An `Allow` for `s3:GetObject` does not make an endpoint reachable. If connections time out, look at connectivity before changing the policy. Conversely, reaching S3 and receiving an AWS error proves a request made it to an AWS endpoint, not that the caller has permission. Use the failure evidence to choose the layer to investigate.

### Not Customer-Level Authorization

If your service receives a request for invoice `0042`, it must verify that the authenticated customer is entitled to invoice `0042` before it calls `InvoiceReader`. Otherwise, a customer can try another valid invoice number and the same role can read it. The role protects the wider AWS account from the billing application; the application's access check protects one customer from another.

### Not a Place to Store Secrets

A role replaces AWS access keys you would otherwise distribute to workloads. It does not store passwords for databases or API tokens for third parties. Store those in a service designed for secrets and use IAM to restrict which workload can retrieve them. Never put secret values in policy documents, application properties, or deployment logs.

**Key points**
- Network reachability and IAM authorization are independent.
- The application must authorize its customer before making an AWS request on the customer's behalf.
- Use IAM to control access to secrets, not to store them.

## Putting It All Together

Review the invoice reader by following the next production request from the customer to the object. The customer is authorized by the application; the application acts in AWS as `billing-invoice-reader`; the policy allows the one S3 operation it needs. If the request fails, each boundary gives you a different question to answer.

```mermaid
flowchart LR
    Customer["Signed-in customer"] --> Billing["Billing access check"]
    Billing -->|Entitled to read invoice| Reader["InvoiceReader"]
    Billing -->|No access| Decline["Application denial"]
    Reader -->|Signed as role| Store["S3 GetObject"]
    Store -->|Allowed| Document["Invoice PDF"]
    Store -->|Denied| Storage["Storage access error"]
```
1. The **Signed-in customer** requests an invoice. The **Billing access check** uses the application's customer and invoice records to decide whether the requester may read it.
2. If the customer is **Entitled to read invoice**, the service calls **InvoiceReader** with the known invoice number.
3. If the customer has **No access**, the service returns an **Application denial** and does not call S3.
4. **InvoiceReader** asks the SDK to make **S3 GetObject**, **Signed as role** using the temporary credentials for `billing-invoice-reader`.
5. If the operation is **Allowed** and the object is present, S3 returns the **Invoice PDF**.
6. If AWS denies the action, **InvoiceReader** sees a **Storage access error**. That is an infrastructure failure for this customer request, not a reason to grant the customer or service more access.

Before shipping, test both the operation you need and one you expect to be denied. On a test instance, check the caller ARN, read a known invoice, and check that a known report object outside the prefix cannot be read. Check that the application rejects a customer who asks for someone else's invoice without sending an S3 request. These checks cover three different failures: the wrong AWS identity, an overbroad AWS grant, and a missing application access check.

Once the service is working with role credentials, retire the old access key after checking for other legitimate consumers. Removing the key from the new deployment is not enough: a copied, still-active key remains usable. Keep the trust and permissions policies in reviewable configuration so that a future request for write access can be evaluated as a new requirement, not slipped into a reader's role.

**Key points**
- Use one role for the invoice reader and grant only the actions and resources it needs.
- Verify the actual runtime identity, a permitted read, and a denied read outside the prefix.
- Retire the old key once the role-based deployment is verified and remaining consumers are accounted for.
