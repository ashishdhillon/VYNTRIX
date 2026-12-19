#include <gtest/gtest.h>
#include "engineer_cpp.h"

// The CppEngineer class is expected to provide a method that processes a user prompt
// and returns a JSON-formatted response. For malformed inputs, it should return a
// response containing an "error" field rather than throwing an exception.

class CppEngineerMalformedPromptTest : public ::testing::Test {
protected:
    // Helper to check if the response contains an error field.
    static bool containsError(const std::string& response) {
        return response.find("\"error\"") != std::string::npos;
    }
};

TEST_F(CppEngineerMalformedPromptTest, EmptyPrompt) {
    CppEngineer engineer;
    std::string response = engineer.generateResponse("");
    // Expect the response to indicate an error rather than throwing.
    EXPECT_TRUE(containsError(response)) << "Response: " << response;
}

TEST_F(CppEngineerMalformedPromptTest, NonJsonPrompt) {
    CppEngineer engineer;
    std::string malformed = "Just some random text, not JSON";
    std::string response = engineer.generateResponse(malformed);
    EXPECT_TRUE(containsError(response)) << "Response: " << response;
}

TEST_F(CppEngineerMalformedPromptTest, MissingRequiredFields) {
    CppEngineer engineer;
    // Assuming the engineer expects a JSON with a "task" field.
    std::string incomplete = "{ \"description\": \"Test without task field\" }";
    std::string response = engineer.generateResponse(incomplete);
    EXPECT_TRUE(containsError(response)) << "Response: " << response;
}
