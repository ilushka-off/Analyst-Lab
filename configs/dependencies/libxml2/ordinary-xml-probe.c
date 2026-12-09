#include <stdio.h>
#include <string.h>
#include <libxml/parser.h>
#include <libxml/tree.h>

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
    printf("{\"accepted\":true,\"compiledHeaderVersion\":\"%s\",\"runtimeVersion\":\"%s\",\"ordinaryXmlCases\":%lu,\"externalResources\":false}\n",
           LIBXML_DOTTED_VERSION, xmlParserVersion, count);
    xmlCleanupParser();
    return 0;
}
