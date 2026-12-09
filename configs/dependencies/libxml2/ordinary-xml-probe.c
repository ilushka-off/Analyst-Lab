#include <stdio.h>
#include <stddef.h>
#include <string.h>
#include <libxml/parser.h>
#include <libxml/tree.h>
#include <libxml/entities.h>

#define FIELD(type, name) printf("\"" #name "\":%lu,", (unsigned long)offsetof(type, name))
static void public_layouts(void) {
    printf("{\"xmlEntity\":{\"bytes\":%lu,\"offsets\":{", (unsigned long)sizeof(xmlEntity));
    FIELD(xmlEntity, _private); FIELD(xmlEntity, type); FIELD(xmlEntity, name);
    FIELD(xmlEntity, children); FIELD(xmlEntity, last); FIELD(xmlEntity, parent);
    FIELD(xmlEntity, next); FIELD(xmlEntity, prev); FIELD(xmlEntity, doc);
    FIELD(xmlEntity, orig); FIELD(xmlEntity, content); FIELD(xmlEntity, length);
    FIELD(xmlEntity, etype); FIELD(xmlEntity, ExternalID); FIELD(xmlEntity, SystemID);
    FIELD(xmlEntity, nexte); FIELD(xmlEntity, URI); FIELD(xmlEntity, owner);
    printf("\"checked\":%lu}},", (unsigned long)offsetof(xmlEntity, checked));
    printf("\"xmlParserInput\":{\"bytes\":%lu,\"offsets\":{", (unsigned long)sizeof(xmlParserInput));
    FIELD(xmlParserInput, buf); FIELD(xmlParserInput, filename); FIELD(xmlParserInput, directory);
    FIELD(xmlParserInput, base); FIELD(xmlParserInput, cur); FIELD(xmlParserInput, end);
    FIELD(xmlParserInput, length); FIELD(xmlParserInput, line); FIELD(xmlParserInput, col);
    FIELD(xmlParserInput, consumed); FIELD(xmlParserInput, free); FIELD(xmlParserInput, encoding);
    FIELD(xmlParserInput, version); FIELD(xmlParserInput, standalone);
    printf("\"id\":%lu}}}", (unsigned long)offsetof(xmlParserInput, id));
}

/* Fixed ordinary documents only: no external resources, fuzzing or CVE input. */
int main(void) {
    const char *documents[] = {
        "<lesson><title>Analyst Lab</title></lesson>",
        "<lesson xmlns='urn:analyst:learning'><title>Курс</title></lesson>",
        "<?xml version='1.0'?><lesson><!--note--><title><![CDATA[A < B]]></title></lesson>",
        "<!DOCTYPE lesson [<!ENTITY label 'Analyst Lab'>]><lesson>&label;</lesson>"
    };
    unsigned long count = sizeof(documents) / sizeof(documents[0]);
    xmlInitParser();
    for (unsigned long index = 0; index < count; ++index) {
        xmlDocPtr document = xmlReadMemory(documents[index], (int)strlen(documents[index]),
                                          "ordinary.xml", "UTF-8", XML_PARSE_NONET);
        if (document == NULL) return 1;
        xmlNodePtr root = xmlDocGetRootElement(document);
        if (root == NULL || !xmlStrEqual(root->name, BAD_CAST "lesson")) return 2;
        xmlChar *text = xmlNodeGetContent(root);
        if (text == NULL || xmlStrlen(text) == 0) return 3;
        xmlFree(text);
        xmlFreeDoc(document);
    }
    printf("{\"accepted\":true,\"compiledHeaderVersion\":\"%s\",\"runtimeVersion\":\"%s\",\"ordinaryXmlCases\":%lu,\"externalResources\":false,\"publicStructLayouts\":",
           LIBXML_DOTTED_VERSION, xmlParserVersion, count);
    public_layouts();
    puts("}");
    xmlCleanupParser();
    return 0;
}
