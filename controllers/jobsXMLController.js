// controllers/jobXMLController.js
const { create } = require("xmlbuilder2");
const axios = require("axios");
const xml2js = require("xml2js");
const Job = require("../models/job");
const Organization = require("../models/organization");
const CustomFieldDefinition = require("../models/customFieldDefinition");

function capitalize(str) {
    if (!str) return "";
    return str.charAt(0).toUpperCase() + str.slice(1).toLowerCase();
}

class JobXMLController {
    constructor(pool) {
        this.jobModel = new Job(pool);
        this.organizationModel = new Organization(pool);
        this.customFieldModel = new CustomFieldDefinition(pool);

        this.getXMLFeed = this.getXMLFeed.bind(this);
        this.importTrigger = this.importTrigger.bind(this);
        this.initTables = this.initTables.bind(this);
    }

    // Initialize related tables so index.js startup init does not fail
    async initTables() {
        if (this.jobModel && typeof this.jobModel.initTable === "function") {
            await this.jobModel.initTable();
        }
        if (this.organizationModel && typeof this.organizationModel.initTable === "function") {
            await this.organizationModel.initTable();
        }
    }

    async getXMLFeed(req, res) {
        try {
            // 1. Fetch all jobs
            const jobs = await this.jobModel.getAll(null);

            // 2. Fetch custom field definitions for jobs to create label -> field_name map
            // Use 'jobs' as used in importTrigger
            const fieldDefinitions = await this.customFieldModel.getByEntityType('jobs');
            const labelToNameMap = {};
            fieldDefinitions.forEach(fd => {
                labelToNameMap[fd.field_label] = fd.field_name;
            });

            const frontendBase = process.env.FRONTEND_URL || "https://yourcrm.com";
            const normalizedBase = frontendBase.replace(/\/$/, "");

            // 3. Filter and map jobs
            const { status, type } = req.query || {};
            const requestedStatus = typeof status === "string" ? status.toLowerCase().trim() : "";
            const requestedType = typeof type === "string" ? type.toLowerCase().trim() : "";

            let filteredJobs = jobs;

            // Default behavior: only expose active/open jobs if no status filter provided
            if (!requestedStatus) {
                filteredJobs = jobs.filter(job => {
                    const cf = typeof job.custom_fields === 'string' ? JSON.parse(job.custom_fields || '{}') : (job.custom_fields || {});
                    // Try to find "Status" field label
                    const statusLabel = fieldDefinitions.find(fd => fd.field_name === 'Field_48')?.field_label || "Status"; // Assuming Field_48 is status based on typical patterns or fallback
                    const customStatus = (cf[statusLabel] || "").toLowerCase();
                    const mainStatus = (job.status || "").toLowerCase();
                    return customStatus === "active" || mainStatus === "open" || mainStatus === "active";
                });
            }

            const feedJobs = filteredJobs.map(job => {
                const cf = typeof job.custom_fields === 'string' ? JSON.parse(job.custom_fields || '{}') : (job.custom_fields || {});

                // Map custom field labels back to Field_X names
                const mappedData = {};
                Object.entries(cf).forEach(([label, value]) => {
                    const fieldName = labelToNameMap[label];
                    if (fieldName) {
                        mappedData[fieldName] = value;
                    }
                });

                return {
                    job: {
                        title: { $: mappedData["Field_1"] || "" },
                        date: { $: mappedData["Field_8"] || "" },
                        expirationDate: { $: mappedData["Field_8"] || "" }, // Map Field_8 to both as requested
                        description: { $: mappedData["Field_6"] || "" },
                        referencenumber: { $: job.record_number != null ? String(job.record_number) : "" },
                        url: { $: mappedData["Field_7"] || `${normalizedBase}/jobs/${job.id}` },
                        company: { $: mappedData["Field_2"] || "" },
                        streetaddress: { $: mappedData["Field_12"] || "" },
                        city: { $: mappedData["Field_14"] || "" },
                        state: { $: mappedData["Field_15"] || "" },
                        postalcode: { $: mappedData["Field_17"] || "" },
                        country: { $: mappedData["Field_16"] || "" },
                        jobtype: { $: mappedData["Field_5"] || "" },
                        salary: { $: mappedData["Field_18"] || "" },
                        category: { $: mappedData["Field_10"] || "" },
                        experience: { $: mappedData["Field_11"] || "" }
                    }
                };
            });

            // Use xmlbuilder2 to create XML with CDATA for all values
            // We use a custom converter or manual mapping since xmlbuilder2 needs specific syntax for CDATA
            const { create } = require("xmlbuilder2");
            const doc = create({ version: '1.0', encoding: 'UTF-8' })
                .ele('source')
                .ele('publisher').txt('Complete Staffing Solutions').up()
                .ele('publisherurl').txt(normalizedBase).up()
                .ele('lastBuildDate').txt(new Date().toISOString()).up();

            feedJobs.forEach(fj => {
                const jobEle = doc.ele('job');
                Object.entries(fj.job).forEach(([key, val]) => {
                    jobEle.ele(key).dat(val.$ || "").up();
                });
                jobEle.up();
            });

            const xml = doc.end({ prettyPrint: true });

            res.setHeader("Content-Type", "application/xml");
            return res.status(200).send(xml);

        } catch (err) {
            console.error("Error generating XML feed:", err);
            return res.status(500).send("Failed to generate XML feed");
        }
    }

    async importTrigger(req, res) {
        try {
            // 1. Check if feed is enabled
            if (process.env.XML_FEED_ENABLE !== 'true') {
                return res.status(401).json({
                    success: false,
                    message: "the xml feed is disabled"
                });
            }

            // 2. Get configuration
            const url = process.env.XML_FEED_URL;
            if (!url) {
                return res.status(400).json({
                    success: false,
                    message: "XML_FEED_URL is not configured"
                });
            }

            const limitStr = process.env.XML_FEED_LIMIT;
            const limit = limitStr ? parseInt(limitStr) : Infinity;

            // 3. Fetch custom field definitions for Jobs to map internal names to labels
            const fieldDefinitions = await this.customFieldModel.getByEntityType('jobs');
            const fieldMap = {};
            fieldDefinitions.forEach(fd => {
                fieldMap[fd.field_name] = fd.field_label;
            });

            // 4. Fetch XML feed
            const response = await axios.get(url);
            const xmlData = response.data;

            // 5. Parse XML using xml2js
            const parser = new xml2js.Parser({
                explicitArray: false,
                trim: true,
                cdata: true
            });
            const result = await parser.parseStringPromise(xmlData);

            // Navigate to the list of jobs
            let jobs = [];
            if (result.source && result.source.job) {
                jobs = Array.isArray(result.source.job) ? result.source.job : [result.source.job];
            } else if (result.jobs && result.jobs.job) {
                jobs = Array.isArray(result.jobs.job) ? result.jobs.job : [result.jobs.job];
            } else if (result.job) {
                jobs = Array.isArray(result.job) ? result.job : [result.job];
            } else {
                console.warn("Could not find standard job structure in XML. Parsed result keys:", Object.keys(result));
            }

            const totalFound = jobs.length;
            const processedJobs = limit !== Infinity ? jobs.slice(0, limit) : jobs;

            let created = 0;
            let updated = 0;
            let skipped = 0;

            const triggerDate = new Date().toISOString().split('T')[0];

            for (const xmlJob of processedJobs) {
                // Map reference number with "J" prefix
                const rawRefNum = xmlJob.referencenumber;
                const rawRecordNumber =
                    rawRefNum !== undefined && rawRefNum !== null && String(rawRefNum).trim() !== ""
                        ? parseInt(String(rawRefNum).trim(), 10)
                        : null;

                // Determine job type from description keywords
                const description = xmlJob.description || "";
                const descriptionLower = description.toLowerCase();
                let employmentType = "";

                const contractKeywords = ["contract", "temporary", "temp", "consultant", "freelance", "contractor"];
                const directHireKeywords = ["direct hire", "permanent", "perm", "full-time", "fulltime", "full time"];
                const executiveKeywords = ["executive", "headhunter", "c-level", "leadership", "vp", "vice president", "director"];

                if (executiveKeywords.some(kw => descriptionLower.includes(kw))) {
                    employmentType = "Executive Search";
                } else if (directHireKeywords.some(kw => descriptionLower.includes(kw)) || (descriptionLower.includes("direct") && descriptionLower.includes("hire"))) {
                    employmentType = "Direct Hire";
                } else if (contractKeywords.some(kw => descriptionLower.includes(kw))) {
                    employmentType = "Contract";
                } else {
                    // Fallback to Contract if no keywords match
                    employmentType = "Contract";
                }

                // Map fields according to user instructions using the Admin Center field labels
                const customFields = {};

                const normalizeJobType = xmlJob.jobtype
                    ?.toLowerCase()
                    .split("_")
                    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
                    .join(" ");

                const rawDate = xmlJob.date;
                const normalizedDate = new Date(rawDate).toISOString().split("T")[0];

                const mappings = {
                    "Field_1": xmlJob.title || "",
                    "Field_4": "Pending",
                    "Field_8": normalizedDate || "",
                    "Field_9": xmlJob.expirationDate || "",
                    "Field_7": xmlJob.url || "",
                    "Field_5": normalizeJobType || xmlJob.jobtype || "",
                    "Field_2": xmlJob.company || "",
                    "Field_6": description,
                    "Field_12": xmlJob.streetaddress || "",
                    "Field_14": xmlJob.city || "",
                    "Field_15": xmlJob.state || "",
                    "Field_16": xmlJob.country || "",
                    "Field_17": xmlJob.postalcode || "",
                    "Field_18": xmlJob.salary || "",
                    "Field_10": xmlJob.category || "",
                    "Field_11": xmlJob.experience || "",
                    "Field_22": "XML feed",
                    "Field_70": triggerDate,
                    "Field_24": "Open"
                };

                // Use labels from fieldMap instead of internal IDs for storage
                for (const [fieldName, value] of Object.entries(mappings)) {
                    const label = fieldMap[fieldName] || fieldName;
                    customFields[label] = value;
                }

                const jobData = {
                    recordNumber: rawRecordNumber,
                    jobTitle: xmlJob.title || "Imported Job",
                    employmentType: employmentType,
                    jobDescription: description,
                    custom_fields: customFields,
                    status: 'Open',
                    userId: 1 // Default to admin user if needed
                };

                const existingJob = rawRecordNumber != null
                    ? await this.jobModel.getByRecordNumber(rawRecordNumber)
                    : null;

                if (!existingJob) {
                    await this.jobModel.create(jobData);
                    created++;
                } else {
                    const existingCf = typeof existingJob.custom_fields === 'string'
                        ? JSON.parse(existingJob.custom_fields)
                        : (existingJob.custom_fields || {});

                    let hasChanged = false;

                    if (existingJob.job_title !== jobData.jobTitle ||
                        existingJob.employment_type !== jobData.employmentType ||
                        existingJob.job_description !== jobData.jobDescription) {
                        hasChanged = true;
                    }

                    if (!hasChanged) {
                        for (const [label, value] of Object.entries(customFields)) {
                            if (existingCf[label] !== value) {
                                hasChanged = true;
                                break;
                            }
                        }
                    }

                    if (hasChanged) {
                        await this.jobModel.update(existingJob.id, jobData);
                        updated++;
                    } else {
                        skipped++;
                    }
                }
            }

            const resultSummary = {
                success: true,
                totalFound,
                limit: limit === Infinity ? "None" : limit,
                created,
                updated,
                skipped
            };

            console.log("XML Import Summary:", resultSummary);
            return res.status(200).json(resultSummary);

        } catch (err) {
            console.error("Error during XML import trigger:", err);
            return res.status(500).json({
                success: false,
                message: "Failed to process XML feed",
                error: err.message
            });
        }
    }
}

module.exports = JobXMLController;
